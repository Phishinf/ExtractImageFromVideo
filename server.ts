import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import {
  createJobRecord,
  deleteJobForOwner,
  getFrameByIdAndJob,
  getFramesForJob,
  getJobForOwner,
  listJobsForOwner,
} from './server/db.ts';
import {
  cleanupExpiredJobs,
  enqueueExtractionJob,
  generateSampleTestVideo,
  probeVideo,
  purgeJobFiles,
} from './server/extractor.ts';
import { type RedactMode, redactFrame } from './server/redactor.ts';
import {
  INCOMING_DIR,
  JOB_TTL_MS,
  MAX_DURATION_SEC,
  MAX_UPLOAD_BYTES,
  SlidingWindowRateLimiter,
  TMP_MEDIA_DIR,
  clearSessionCookie,
  confinePath,
  ensureMediaDirs,
  generateSessionToken,
  hasSufficientDiskSpace,
  hashSessionToken,
  isValidUuidV4,
  setNoStoreHeaders,
  setSessionCookie,
  signMediaUrl,
  structuredLog,
  validateVideoMagicBytes,
  verifyCsrfOrigin,
  verifyMediaSignature,
} from './server/security.ts';

ensureMediaDirs();

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(cookieParser());
app.use(express.json({ limit: '64kb' }));

const uploadRateLimiter = new SlidingWindowRateLimiter(5, 60_000);

const uploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    ensureMediaDirs();
    cb(null, INCOMING_DIR);
  },
  filename: (_req, _file, cb) => {
    cb(null, `${crypto.randomUUID()}.upload`);
  },
});

const uploadMiddleware = multer({
  storage: uploadStorage,
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
    fields: 10,
  },
});

// Enforce no-store caching and strict security headers on all /api responses
app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
  setNoStoreHeaders(res);
  next();
});

function parseBoundedInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function parseBoundedFloat(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const num = Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function getOrCreateSession(
  req: Request,
  res: Response,
): { sid: string; sessionHash: string } {
  const existingSid =
    typeof req.cookies?.sid === 'string' && /^[0-9a-f]{64}$/i.test(req.cookies.sid)
      ? req.cookies.sid
      : null;

  const sid = existingSid ?? generateSessionToken();
  setSessionCookie(req, res, sid);
  return { sid, sessionHash: hashSessionToken(sid) };
}

function getExistingSessionHash(req: Request): string | null {
  const sid = req.cookies?.sid;
  if (typeof sid !== 'string' || !/^[0-9a-f]{64}$/i.test(sid)) {
    return null;
  }
  return hashSessionToken(sid);
}

function serializeJobResponse(job: ReturnType<typeof getJobForOwner>) {
  if (!job) return null;
  const frames =
    job.status === 'COMPLETED'
      ? getFramesForJob(job.id).map((frame) => ({
          frame_id: frame.id,
          file_name: frame.file_name,
          timestamp_sec: frame.timestamp_sec,
          sharpness_score: frame.sharpness_score,
          width: frame.width,
          height: frame.height,
          file_size_bytes: frame.file_size_bytes,
          download_url: signMediaUrl(job.id, frame.id, job.expires_at),
        }))
      : [];

  return {
    job_id: job.id,
    status: job.status,
    progress_pct: job.progress_pct,
    video_duration: job.video_duration,
    frame_count: job.frame_count,
    candidates_evaluated: job.candidates_evaluated,
    rejected_exposure: job.rejected_exposure,
    rejected_blur: job.rejected_blur,
    rejected_duplicate: job.rejected_duplicate,
    error_code: job.error_code,
    created_at: job.created_at,
    expires_at: job.expires_at,
    frames,
  };
}

app.get('/api/v1/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok' });
});

app.get('/api/v1/config', (_req: Request, res: Response) => {
  res.json({
    gemini_api_key_configured: Boolean(process.env.GEMINI_API_KEY),
  });
});

app.get('/api/v1/session/jobs', (req: Request, res: Response) => {
  const sessionHash = getExistingSessionHash(req);
  if (!sessionHash) {
    res.json({ jobs: [] });
    return;
  }
  const jobs = listJobsForOwner(sessionHash).map((j) => serializeJobResponse(j));
  res.json({ jobs });
});

app.post('/api/v1/jobs', (req: Request, res: Response) => {
  if (!verifyCsrfOrigin(req)) {
    res.status(403).json({ error: 'FORBIDDEN_ORIGIN' });
    return;
  }

  const clientIp = req.ip || 'unknown';
  const rate = uploadRateLimiter.check(clientIp);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      retry_after_sec: rate.retryAfterSec,
    });
    return;
  }

  const disk = hasSufficientDiskSpace();
  if (!disk.ok) {
    res.status(507).json({ error: disk.reason || 'INSUFFICIENT_STORAGE' });
    return;
  }

  uploadMiddleware.single('file')(req, res, async (err: unknown) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'FILE_TOO_LARGE' });
        return;
      }
      res.status(400).json({ error: 'UPLOAD_ERROR' });
      return;
    }
    if (err) {
      res.status(400).json({ error: 'UPLOAD_ERROR' });
      return;
    }

    const uploadedFile = req.file;
    if (!uploadedFile) {
      res.status(400).json({ error: 'MISSING_VIDEO_FILE' });
      return;
    }

    const incomingPath = confinePath(
      INCOMING_DIR,
      path.basename(uploadedFile.path),
    );

    try {
      // FR-1.3 Magic-byte inspection (ftyp ISO BMFF header)
      const validMagic = await validateVideoMagicBytes(incomingPath);
      if (!validMagic) {
        await fs.promises.rm(incomingPath, { force: true }).catch(() => {});
        res.status(415).json({ error: 'UNSUPPORTED_MEDIA_TYPE' });
        return;
      }

      // FR-1.3 ffprobe stream verification
      let probe: Awaited<ReturnType<typeof probeVideo>>;
      try {
        probe = await probeVideo(incomingPath);
      } catch (probeErr) {
        await fs.promises.rm(incomingPath, { force: true }).catch(() => {});
        if ((probeErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
          structuredLog('error', 'ffprobe_missing', {
            hint: 'Install ffmpeg (e.g. `brew install ffmpeg`) so ffprobe is on PATH',
          });
          res.status(500).json({ error: 'FFPROBE_NOT_AVAILABLE' });
          return;
        }
        res.status(415).json({ error: 'CORRUPTED_OR_INVALID_STREAM' });
        return;
      }

      if (probe.duration > MAX_DURATION_SEC) {
        await fs.promises.rm(incomingPath, { force: true }).catch(() => {});
        res.status(422).json({
          error: 'VIDEO_DURATION_EXCEEDED',
          max_duration_sec: MAX_DURATION_SEC,
        });
        return;
      }

      const maxFrames = parseBoundedInt(req.body?.max_frames, 1, 50, 20);
      const sharpnessThreshold = parseBoundedFloat(
        req.body?.sharpness_threshold,
        20,
        500,
        100,
      );
      const sampleFps = parseBoundedFloat(req.body?.sample_fps, 1, 10, 3);

      const { sessionHash } = getOrCreateSession(req, res);
      const jobId = crypto.randomUUID();
      const jobDir = confinePath(TMP_MEDIA_DIR, jobId);
      const sourcePath = confinePath(jobDir, 'source.vid');

      await fs.promises.mkdir(jobDir, { recursive: true, mode: 0o700 });
      await fs.promises.rename(incomingPath, sourcePath);

      const now = Date.now();
      const createdAt = new Date(now).toISOString();
      const expiresAt = new Date(now + JOB_TTL_MS).toISOString();

      createJobRecord({
        id: jobId,
        sessionHash,
        videoDuration: Number(probe.duration.toFixed(2)),
        createdAt,
        expiresAt,
      });

      enqueueExtractionJob(jobId, {
        maxFrames,
        sharpnessThreshold,
        sampleFps,
      });

      structuredLog('info', 'job_queued', {
        jobId,
        durationSec: Number(probe.duration.toFixed(2)),
      });

      res.status(202).json({
        job_id: jobId,
        status: 'QUEUED',
        expires_at: expiresAt,
      });
    } catch {
      await fs.promises.rm(incomingPath, { force: true }).catch(() => {});
      res.status(500).json({ error: 'INGESTION_FAILED' });
    }
  });
});

app.post('/api/v1/jobs/sample', async (req: Request, res: Response) => {
  if (!verifyCsrfOrigin(req)) {
    res.status(403).json({ error: 'FORBIDDEN_ORIGIN' });
    return;
  }

  const clientIp = req.ip || 'unknown';
  const rate = uploadRateLimiter.check(clientIp);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      retry_after_sec: rate.retryAfterSec,
    });
    return;
  }

  const disk = hasSufficientDiskSpace();
  if (!disk.ok) {
    res.status(507).json({ error: disk.reason || 'INSUFFICIENT_STORAGE' });
    return;
  }

  const jobId = crypto.randomUUID();
  const jobDir = confinePath(TMP_MEDIA_DIR, jobId);
  const sourcePath = confinePath(jobDir, 'source.vid');

  try {
    await fs.promises.mkdir(jobDir, { recursive: true, mode: 0o700 });
    await generateSampleTestVideo(sourcePath);

    const validMagic = await validateVideoMagicBytes(sourcePath);
    if (!validMagic) {
      await purgeJobFiles(jobId).catch(() => {});
      res.status(500).json({ error: 'SAMPLE_GENERATION_FAILED' });
      return;
    }

    const probe = await probeVideo(sourcePath);
    const maxFrames = parseBoundedInt(req.body?.max_frames, 1, 50, 20);
    const sharpnessThreshold = parseBoundedFloat(
      req.body?.sharpness_threshold,
      20,
      500,
      100,
    );
    const sampleFps = parseBoundedFloat(req.body?.sample_fps, 1, 10, 3);

    const { sessionHash } = getOrCreateSession(req, res);
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + JOB_TTL_MS).toISOString();

    createJobRecord({
      id: jobId,
      sessionHash,
      videoDuration: Number(probe.duration.toFixed(2)),
      createdAt,
      expiresAt,
    });

    enqueueExtractionJob(jobId, {
      maxFrames,
      sharpnessThreshold,
      sampleFps,
    });

    structuredLog('info', 'sample_job_queued', { jobId });

    res.status(202).json({
      job_id: jobId,
      status: 'QUEUED',
      expires_at: expiresAt,
    });
  } catch {
    await purgeJobFiles(jobId).catch(() => {});
    res.status(500).json({ error: 'SAMPLE_GENERATION_FAILED' });
  }
});

app.get('/api/v1/jobs/:jobId', (req: Request, res: Response) => {
  const { jobId } = req.params;
  if (!isValidUuidV4(jobId)) {
    res.status(404).json({ error: 'JOB_NOT_FOUND' });
    return;
  }

  const sessionHash = getExistingSessionHash(req);
  if (!sessionHash) {
    res.status(404).json({ error: 'JOB_NOT_FOUND' });
    return;
  }

  const job = getJobForOwner(jobId, sessionHash);
  if (!job) {
    res.status(404).json({ error: 'JOB_NOT_FOUND' });
    return;
  }

  res.json(serializeJobResponse(job));
});

app.get(
  '/api/v1/jobs/:jobId/frames/:frameId',
  (req: Request, res: Response) => {
    const { jobId, frameId } = req.params;
    if (!isValidUuidV4(jobId) || !isValidUuidV4(frameId)) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    const sessionHash = getExistingSessionHash(req);
    if (!sessionHash) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    const job = getJobForOwner(jobId, sessionHash);
    if (!job || job.status !== 'COMPLETED') {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    if (!verifyMediaSignature(jobId, frameId, req.query.exp, req.query.sig)) {
      res.status(403).json({ error: 'INVALID_OR_EXPIRED_SIGNATURE' });
      return;
    }

    const frame = getFrameByIdAndJob(frameId, jobId);
    if (!frame) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    let filePath: string;
    try {
      filePath = confinePath(TMP_MEDIA_DIR, jobId, 'frames', frame.file_name);
    } catch {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="sharp_${frame.file_name}"`,
    );
    setNoStoreHeaders(res);

    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(404).json({ error: 'NOT_FOUND' });
      }
    });
    stream.pipe(res);
  },
);

app.get('/api/v1/jobs/:jobId/download-zip', (req: Request, res: Response) => {
  const { jobId } = req.params;
  if (!isValidUuidV4(jobId)) {
    res.status(404).json({ error: 'NOT_FOUND' });
    return;
  }

  const sessionHash = getExistingSessionHash(req);
  if (!sessionHash) {
    res.status(404).json({ error: 'NOT_FOUND' });
    return;
  }

  const job = getJobForOwner(jobId, sessionHash);
  if (!job || job.status !== 'COMPLETED') {
    res.status(404).json({ error: 'NOT_FOUND' });
    return;
  }

  let frames = getFramesForJob(jobId);
  if (typeof req.query.frames === 'string' && req.query.frames.trim() !== '') {
    const requestedIds = req.query.frames
      .split(',')
      .map((s) => s.trim())
      .filter((id) => isValidUuidV4(id));
    const allowedSet = new Set(requestedIds);
    frames = frames.filter((f) => allowedSet.has(f.id));
  }

  if (frames.length === 0) {
    res.status(404).json({ error: 'NO_FRAMES_SELECTED' });
    return;
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="sharp-frames-${jobId.slice(0, 8)}.zip"`,
  );
  setNoStoreHeaders(res);

  const archive = new ZipArchive({ zlib: { level: 6 } });
  archive.on('error', () => {
    if (!res.headersSent) {
      res.status(500).json({ error: 'ARCHIVE_FAILED' });
    } else {
      res.end();
    }
  });

  archive.pipe(res);

  for (const frame of frames) {
    try {
      const filePath = confinePath(TMP_MEDIA_DIR, jobId, 'frames', frame.file_name);
      if (fs.existsSync(filePath)) {
        archive.file(filePath, { name: `sharp_${frame.file_name}` });
      }
    } catch {
      // skip invalid path
    }
  }

  void archive.finalize();
});

app.delete('/api/v1/jobs/:jobId', async (req: Request, res: Response) => {
  if (!verifyCsrfOrigin(req)) {
    res.status(403).json({ error: 'FORBIDDEN_ORIGIN' });
    return;
  }

  const { jobId } = req.params;
  if (!isValidUuidV4(jobId)) {
    res.status(404).json({ error: 'JOB_NOT_FOUND' });
    return;
  }

  const sessionHash = getExistingSessionHash(req);
  if (!sessionHash) {
    res.status(404).json({ error: 'JOB_NOT_FOUND' });
    return;
  }

  const deleted = deleteJobForOwner(jobId, sessionHash);
  if (!deleted) {
    res.status(404).json({ error: 'JOB_NOT_FOUND' });
    return;
  }

  await purgeJobFiles(jobId).catch(() => {});

  // Wipe remaining active jobs for the invalidated session if none remain
  const remaining = listJobsForOwner(sessionHash);
  if (remaining.length === 0) {
    clearSessionCookie(req, res);
    res.setHeader('Clear-Site-Data', '"cache", "storage", "cookies"');
  } else {
    res.setHeader('Clear-Site-Data', '"cache", "storage"');
  }

  structuredLog('info', 'job_purged', { jobId });
  res.json({ purged: true });
});

app.post(
  '/api/v1/jobs/:jobId/frames/:frameId/redact',
  async (req: Request, res: Response) => {
    if (!verifyCsrfOrigin(req)) {
      res.status(403).json({ error: 'FORBIDDEN_ORIGIN' });
      return;
    }

    const { jobId, frameId } = req.params;
    if (!isValidUuidV4(jobId) || !isValidUuidV4(frameId)) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    const sessionHash = getExistingSessionHash(req);
    if (!sessionHash) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    const job = getJobForOwner(jobId, sessionHash);
    if (!job || job.status !== 'COMPLETED') {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    const frame = getFrameByIdAndJob(frameId, jobId);
    if (!frame) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    // Validate redaction options from request body
    const allowedModes: RedactMode[] = ['none', 'blur', 'fill'];
    const rawFace = req.body?.face_mode;
    const rawBody = req.body?.body_mode;
    const rawText = req.body?.text_mode;

    const faceMode: RedactMode = allowedModes.includes(rawFace) ? rawFace : 'none';
    const bodyMode: RedactMode = allowedModes.includes(rawBody) ? rawBody : 'none';
    const textMode: RedactMode = allowedModes.includes(rawText) ? rawText : 'none';

    if (faceMode === 'none' && bodyMode === 'none' && textMode === 'none') {
      res.status(400).json({ error: 'NO_REDACTION_MODES_SELECTED' });
      return;
    }

    let filePath: string;
    try {
      filePath = confinePath(TMP_MEDIA_DIR, jobId, 'frames', frame.file_name);
    } catch {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    try {
      const result = await redactFrame(filePath, { faceMode, bodyMode, textMode });
      const newUrl = signMediaUrl(jobId, frameId, job.expires_at);
      structuredLog('info', 'frame_redacted', {
        jobId,
        frameId,
        facesFound: result.facesFound,
        textRegionsFound: result.textRegionsFound,
        applied: result.applied,
      });
      res.json({
        applied: result.applied,
        faces_found: result.facesFound,
        bodies_found: result.bodiesFound,
        text_regions_found: result.textRegionsFound,
        url: newUrl,
      });
    } catch (err) {
      structuredLog('error', 'redaction_failed', {
        jobId,
        frameId,
        detail: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json({ error: 'REDACTION_FAILED' });
    }
  },
);

// Cleanup expired jobs every 120 seconds (FR-4.2) and on boot
void cleanupExpiredJobs();
setInterval(() => {
  void cleanupExpiredJobs();
  uploadRateLimiter.prune();
}, 120_000);

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, { maxAge: '1h' }));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(3000, '0.0.0.0', () => {
    structuredLog('info', 'server_listening', { port: 3000 });
  });
}

void startServer();
