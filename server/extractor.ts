import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import sharp from 'sharp';
import {
  completeJobRecord,
  deleteExpiredJobRecord,
  failJobRecord,
  getExpiredJobIds,
  insertExtractedFrame,
  updateJobProgress,
} from './db.ts';
import {
  TMP_MEDIA_DIR,
  confinePath,
  structuredLog,
} from './security.ts';

const execFileAsync = promisify(execFile);
const requireOptional = createRequire(import.meta.url);

/**
 * Resolve an ffmpeg/ffprobe binary: env override -> bundled npm package
 * (ffmpeg-static / ffprobe-static, if installed) -> plain name on PATH.
 */
function resolveBinary(envVar: string, pkg: string, fallback: string): string {
  const fromEnv = process.env[envVar];
  if (fromEnv) return fromEnv;
  try {
    const mod = requireOptional(pkg) as string | { path?: string } | null;
    const candidate = typeof mod === 'string' ? mod : mod?.path;
    if (candidate && fs.existsSync(candidate)) return candidate;
  } catch {
    // package not installed; fall through to PATH lookup
  }
  return fallback;
}

export const FFMPEG_BIN = resolveBinary('FFMPEG_PATH', 'ffmpeg-static', 'ffmpeg');
export const FFPROBE_BIN = resolveBinary('FFPROBE_PATH', 'ffprobe-static', 'ffprobe');

export interface VideoProbeResult {
  duration: number;
  width: number;
  height: number;
  codec: string;
}

export interface ExtractionOptions {
  maxFrames: number;
  sharpnessThreshold: number;
  sampleFps: number;
}

interface CandidateMetrics {
  index: number;
  filePath: string;
  timestampSec: number;
  sharpnessScore: number;
  meanBrightness: number;
  stdDevContrast: number;
  dHash: bigint;
  width: number;
  height: number;
}

interface QueueItem {
  jobId: string;
  options: ExtractionOptions;
}

const WORKER_CONCURRENCY = 2;
let activeWorkers = 0;
const jobQueue: QueueItem[] = [];

export async function probeVideo(filePath: string): Promise<VideoProbeResult> {
  const { stdout } = await execFileAsync(
    FFPROBE_BIN,
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_type,codec_name,width,height,duration:format=duration',
      '-of',
      'json',
      filePath,
    ],
    { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
  );

  const parsed = JSON.parse(stdout) as {
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      duration?: string;
    }>;
    format?: { duration?: string };
  };

  const stream = parsed.streams?.[0];
  if (!stream || stream.codec_type !== 'video') {
    throw new Error('NO_VIDEO_STREAM');
  }

  const width = Number(stream.width || 0);
  const height = Number(stream.height || 0);
  if (width <= 0 || height <= 0) {
    throw new Error('INVALID_VIDEO_DIMENSIONS');
  }

  const rawDuration = stream.duration || parsed.format?.duration || '0';
  const duration = Number.parseFloat(rawDuration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('INVALID_VIDEO_DURATION');
  }

  return {
    duration,
    width,
    height,
    codec: stream.codec_name || 'unknown',
  };
}

/**
 * Generates a synthetic 6-second 1280x720 MP4 test clip containing sharp patterns,
 * motion-blurred frames, underexposed black frames, and a near-duplicate hold
 * for one-click pipeline verification.
 */
export async function generateSampleTestVideo(outputPath: string): Promise<void> {
  const filterGraph = [
    // Segment 1 (0..1.5s): Sharp crisp mandelbrot / optical grid scene
    'testsrc2=size=1280x720:rate=24:duration=1.5[s1]',
    // Segment 2 (1.5..2.8s): Black underexposed frames (rejected by exposure gate)
    'color=c=black:s=1280x720:r=24:d=1.3[s2]',
    // Segment 3 (2.8..4.2s): Heavily motion-blurred scene (rejected by Laplacian threshold)
    'smptehdbars=size=1280x720:rate=24:duration=1.4,boxblur=luma_radius=18:luma_power=2[s3]',
    // Segment 4 (4.2..6.0s): Sharp SMPTE HD calibration bars + crisp overlay
    'smptehdbars=size=1280x720:rate=24:duration=1.8,drawgrid=w=64:h=64:t=2:c=white@0.45[s4]',
    '[s1][s2][s3][s4]concat=n=4:v=1:a=0[outv]',
  ].join(';');

  await execFileAsync(
    FFMPEG_BIN,
    [
      '-y',
      '-filter_complex',
      filterGraph,
      '-map',
      '[outv]',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      outputPath,
    ],
    { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
  );
}

function computeBrightnessAndContrast(data: Buffer): {
  mean: number;
  stdDev: number;
} {
  const n = data.length;
  if (n === 0) return { mean: 0, stdDev: 0 };

  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += data[i];
  }
  const mean = sum / n;

  let sqDiffSum = 0;
  for (let i = 0; i < n; i++) {
    const diff = data[i] - mean;
    sqDiffSum += diff * diff;
  }
  const stdDev = Math.sqrt(sqDiffSum / n);
  return { mean, stdDev };
}

/**
 * Computes Variance of Laplacian: Var(∇² I_gray) using the 4-neighbor 3x3 kernel
 * [0, 1, 0; 1, -4, 1; 0, 1, 0] matching OpenCV's CV_64F Laplacian variance metric.
 */
function computeLaplacianVariance(
  data: Buffer,
  width: number,
  height: number,
): number {
  if (width < 3 || height < 3) return 0;

  let sum = 0;
  let sumSq = 0;
  const count = (width - 2) * (height - 2);

  for (let y = 1; y < height - 1; y++) {
    const rowOffset = y * width;
    const prevRowOffset = (y - 1) * width;
    const nextRowOffset = (y + 1) * width;

    for (let x = 1; x < width - 1; x++) {
      const center = data[rowOffset + x];
      const lap =
        data[prevRowOffset + x] +
        data[nextRowOffset + x] +
        data[rowOffset + x - 1] +
        data[rowOffset + x + 1] -
        4 * center;
      sum += lap;
      sumSq += lap * lap;
    }
  }

  const mean = sum / count;
  return sumSq / count - mean * mean;
}

/**
 * Computes a 64-bit Difference Hash (dHash) from a 9x8 grayscale thumbnail.
 */
async function computeDHash(imagePath: string): Promise<bigint> {
  const { data } = await sharp(imagePath)
    .greyscale()
    .resize(9, 8, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let hash = 0n;
  let bit = 0n;
  for (let y = 0; y < 8; y++) {
    const rowOffset = y * 9;
    for (let x = 0; x < 8; x++) {
      if (data[rowOffset + x] > data[rowOffset + x + 1]) {
        hash |= 1n << bit;
      }
      bit += 1n;
    }
  }
  return hash;
}

function hammingDistance(a: bigint, b: bigint): number {
  let x = a ^ b;
  let dist = 0;
  while (x > 0n) {
    dist += Number(x & 1n);
    x >>= 1n;
  }
  return dist;
}

async function analyzeCandidateFrame(
  filePath: string,
  index: number,
  timestampSec: number,
): Promise<{
  meanBrightness: number;
  stdDevContrast: number;
  sharpnessScore: number;
  width: number;
  height: number;
  dHash: bigint;
}> {
  const meta = await sharp(filePath).metadata();
  const origWidth = meta.width || 0;
  const origHeight = meta.height || 0;

  // Compute Laplacian on native resolution up to 960px wide for consistent scoring & fast CPU runtime
  const evalPipeline = sharp(filePath).greyscale();
  if (origWidth > 960) {
    evalPipeline.resize({ width: 960, withoutEnlargement: true });
  }
  const { data, info } = await evalPipeline
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { mean, stdDev } = computeBrightnessAndContrast(data);
  const sharpnessScore = computeLaplacianVariance(data, info.width, info.height);
  const dHash = await computeDHash(filePath);

  return {
    meanBrightness: mean,
    stdDevContrast: stdDev,
    sharpnessScore,
    width: origWidth,
    height: origHeight,
    dHash,
  };
}

function parseShowinfoTimestamps(stderr: string): number[] {
  const timestamps: number[] = [];
  const regex = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(stderr)) !== null) {
    const t = Number.parseFloat(match[1]);
    if (Number.isFinite(t)) {
      timestamps.push(t);
    }
  }
  return timestamps;
}

async function processExtractionJob(
  jobId: string,
  options: ExtractionOptions,
): Promise<void> {
  const jobDir = confinePath(TMP_MEDIA_DIR, jobId);
  const sourcePath = confinePath(jobDir, 'source.vid');
  const candidatesDir = confinePath(jobDir, 'candidates');
  const framesDir = confinePath(jobDir, 'frames');

  try {
    updateJobProgress(jobId, 'PROCESSING', 10);
    await fs.promises.mkdir(candidatesDir, { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(framesDir, { recursive: true, mode: 0o700 });

    const probe = await probeVideo(sourcePath);
    // Cap candidate frame count to ~240 frames by adjusting effective sampling rate for very long clips
    const maxCandidates = 240;
    const effectiveFps =
      probe.duration * options.sampleFps > maxCandidates
        ? Math.max(0.25, maxCandidates / probe.duration)
        : options.sampleFps;

    updateJobProgress(jobId, 'PROCESSING', 20);

    const pattern = path.join(candidatesDir, 'cand_%05d.png');
    const { stderr } = await execFileAsync(
      FFMPEG_BIN,
      [
        '-y',
        '-i',
        sourcePath,
        '-vf',
        `fps=${effectiveFps.toFixed(4)},showinfo`,
        '-fps_mode',
        'vfr',
        pattern,
      ],
      { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
    );

    const parsedTimestamps = parseShowinfoTimestamps(stderr);
    const candidateFiles = (await fs.promises.readdir(candidatesDir))
      .filter((f) => f.endsWith('.png'))
      .sort();

    if (candidateFiles.length === 0) {
      failJobRecord(jobId, 'NO_FRAMES_DECODED');
      return;
    }

    updateJobProgress(jobId, 'PROCESSING', 45);

    let rejectedExposure = 0;
    let rejectedBlur = 0;
    const surviving: CandidateMetrics[] = [];

    for (let i = 0; i < candidateFiles.length; i++) {
      const fileName = candidateFiles[i];
      const filePath = confinePath(candidatesDir, fileName);
      const timestampSec =
        parsedTimestamps[i] !== undefined
          ? parsedTimestamps[i]
          : i / effectiveFps;

      const metrics = await analyzeCandidateFrame(filePath, i, timestampSec);

      // FR-2.2 Exposure & Contrast Gate
      if (
        metrics.meanBrightness < 20 ||
        metrics.meanBrightness > 235 ||
        metrics.stdDevContrast < 15
      ) {
        rejectedExposure++;
      } else if (metrics.sharpnessScore < options.sharpnessThreshold) {
        // FR-2.3 Sharpness Threshold
        rejectedBlur++;
      } else {
        surviving.push({
          index: i,
          filePath,
          timestampSec,
          sharpnessScore: metrics.sharpnessScore,
          meanBrightness: metrics.meanBrightness,
          stdDevContrast: metrics.stdDevContrast,
          dHash: metrics.dHash,
          width: metrics.width,
          height: metrics.height,
        });
      }

      if (i % 4 === 0 || i === candidateFiles.length - 1) {
        const pct = 45 + Math.round(((i + 1) / candidateFiles.length) * 35);
        updateJobProgress(jobId, 'PROCESSING', pct);
      }
    }

    // FR-2.4 Perceptual Deduplication (64-bit dHash, Hamming distance <= 6)
    const deduplicated: CandidateMetrics[] = [];
    let rejectedDuplicate = 0;

    for (const candidate of surviving) {
      let matchedIndex = -1;
      for (let j = 0; j < deduplicated.length; j++) {
        if (hammingDistance(candidate.dHash, deduplicated[j].dHash) <= 6) {
          matchedIndex = j;
          break;
        }
      }

      if (matchedIndex === -1) {
        deduplicated.push(candidate);
      } else {
        rejectedDuplicate++;
        if (candidate.sharpnessScore > deduplicated[matchedIndex].sharpnessScore) {
          deduplicated[matchedIndex] = candidate;
        }
      }
    }

    // Select top N by sharpness, then order chronologically by timestamp
    const topFrames = deduplicated
      .sort((a, b) => b.sharpnessScore - a.sharpnessScore)
      .slice(0, options.maxFrames)
      .sort((a, b) => a.timestampSec - b.timestampSec);

    updateJobProgress(jobId, 'PROCESSING', 85);

    // FR-2.5 Export EXIF/XMP/GPS-stripped JPEGs (quality=95, chroma 4:4:4)
    for (let i = 0; i < topFrames.length; i++) {
      const item = topFrames[i];
      const frameId = crypto.randomUUID();
      const outFileName = `frame_${String(i + 1).padStart(3, '0')}.jpg`;
      const outPath = confinePath(framesDir, outFileName);

      // Sharp strips all EXIF, XMP, IPTC, and GPS metadata by default when .withMetadata() is omitted
      await sharp(item.filePath)
        .jpeg({
          quality: 95,
          chromaSubsampling: '4:4:4',
          mozjpeg: false,
        })
        .toFile(outPath);

      const stat = await fs.promises.stat(outPath);

      insertExtractedFrame({
        id: frameId,
        job_id: jobId,
        file_name: outFileName,
        timestamp_sec: Number(item.timestampSec.toFixed(2)),
        sharpness_score: Number(item.sharpnessScore.toFixed(2)),
        width: item.width,
        height: item.height,
        file_size_bytes: stat.size,
      });
    }

    completeJobRecord({
      jobId,
      frameCount: topFrames.length,
      candidatesEvaluated: candidateFiles.length,
      rejectedExposure,
      rejectedBlur,
      rejectedDuplicate,
    });

    structuredLog('info', 'job_completed', {
      jobId,
      candidates: candidateFiles.length,
      exported: topFrames.length,
      rejectedExposure,
      rejectedBlur,
      rejectedDuplicate,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'EXTRACTION_FAILED';
    const safeCode =
      message === 'NO_VIDEO_STREAM' ||
      message === 'INVALID_VIDEO_DIMENSIONS' ||
      message === 'INVALID_VIDEO_DURATION'
        ? message
        : 'EXTRACTION_FAILED';
    failJobRecord(jobId, safeCode);
    structuredLog('error', 'job_failed', { jobId, errorCode: safeCode, detail: message });
  } finally {
    // Immediately wipe raw source video & intermediate PNGs to minimize ephemeral footprint
    await fs.promises.rm(candidatesDir, { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(sourcePath, { force: true }).catch(() => {});
  }
}

function drainQueue(): void {
  while (activeWorkers < WORKER_CONCURRENCY && jobQueue.length > 0) {
    const next = jobQueue.shift()!;
    activeWorkers++;
    processExtractionJob(next.jobId, next.options)
      .catch(() => {
        failJobRecord(next.jobId, 'EXTRACTION_FAILED');
      })
      .finally(() => {
        activeWorkers--;
        drainQueue();
      });
  }
}

export function enqueueExtractionJob(
  jobId: string,
  options: ExtractionOptions,
): void {
  jobQueue.push({ jobId, options });
  drainQueue();
}

export async function purgeJobFiles(jobId: string): Promise<void> {
  const jobDir = confinePath(TMP_MEDIA_DIR, jobId);
  await fs.promises.rm(jobDir, { recursive: true, force: true });
}

export async function cleanupExpiredJobs(): Promise<number> {
  const expiredIds = getExpiredJobIds();
  let cleaned = 0;
  for (const jobId of expiredIds) {
    await purgeJobFiles(jobId).catch(() => {});
    deleteExpiredJobRecord(jobId);
    cleaned++;
  }
  if (cleaned > 0) {
    structuredLog('info', 'ttl_cleanup', { purgedCount: cleaned });
  }
  return cleaned;
}
