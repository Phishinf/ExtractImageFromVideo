import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import sharp, { type OverlayOptions } from 'sharp';
import { structuredLog } from './security.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// @tensorflow/tfjs-node 4.x calls util.isNullOrUndefined, which Node 23+
// removed. Restore it before tfjs-node loads so face detection works on
// current Node versions (it is a no-op on Node 22, where it still exists).
const legacyUtil = util as typeof util & {
  isNullOrUndefined?: (value: unknown) => value is null | undefined;
};
if (typeof legacyUtil.isNullOrUndefined !== 'function') {
  legacyUtil.isNullOrUndefined = (value: unknown): value is null | undefined =>
    value === null || value === undefined;
}

export type RedactMode = 'none' | 'blur' | 'fill';

export interface RedactOptions {
  faceMode: RedactMode;
  bodyMode: RedactMode;
  textMode: RedactMode;
}

export interface RedactResult {
  facesFound: number;
  bodiesFound: number;
  textRegionsFound: number;
  applied: boolean;
}

interface BBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

// Lazy-initialized face detector singleton
type FaceDetectFn = (imagePath: string) => Promise<BBox[]>;
let _faceDetector: FaceDetectFn | null = null;
let _faceDetectorLoadPromise: Promise<FaceDetectFn> | null = null;

async function loadFaceDetector(): Promise<FaceDetectFn> {
  if (_faceDetector) return _faceDetector;
  if (_faceDetectorLoadPromise) return _faceDetectorLoadPromise;

  _faceDetectorLoadPromise = (async (): Promise<FaceDetectFn> => {
    try {
      // tfjs-node must be imported first so the native backend is registered
      // face-api.node.js also imports tfjs-node internally — the shared singleton
      // ensures they use the same backend.
      const tf = (await import('@tensorflow/tfjs-node')) as any;
      const faceapi = (await import('@vladmandic/face-api')) as any;

      const modelDir = path.join(
        __dirname,
        '..',
        'node_modules',
        '@vladmandic',
        'face-api',
        'model',
      );

      await faceapi.nets.ssdMobilenetv1.loadFromDisk(modelDir);
      structuredLog('info', 'face_model_loaded', { modelDir });

      const detector: FaceDetectFn = async (imagePath: string) => {
        const imageBuffer = await fs.promises.readFile(imagePath);
        const tensor = tf.node.decodeImage(imageBuffer, 3);
        try {
          const detections = await faceapi.detectAllFaces(
            tensor,
            new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5 }),
          );
          return detections.map((d: any) => ({
            x: Math.max(0, Math.round(d.box.x)),
            y: Math.max(0, Math.round(d.box.y)),
            w: Math.round(d.box.width),
            h: Math.round(d.box.height),
          }));
        } finally {
          tensor.dispose();
        }
      };

      _faceDetector = detector;
      return detector;
    } catch (err) {
      structuredLog('warn', 'face_model_load_failed', {
        detail: err instanceof Error ? err.message : String(err),
      });
      // Graceful degradation: return no-op detector
      const noop: FaceDetectFn = async () => [];
      _faceDetector = noop;
      return noop;
    }
  })();

  return _faceDetectorLoadPromise;
}

function expandFaceToBody(face: BBox, imgW: number, imgH: number): BBox {
  // Human head-to-body ratio ≈ 1:7. Expand width for shoulders.
  const bodyW = Math.round(face.w * 2.5);
  const bodyX = Math.max(0, Math.round(face.x + face.w / 2 - bodyW / 2));
  const bodyY = face.y;
  const bodyH = Math.min(imgH - bodyY, Math.round(face.h * 7));
  const clampedW = Math.min(imgW - bodyX, bodyW);
  return { x: bodyX, y: bodyY, w: clampedW, h: bodyH };
}

async function detectTextRegions(imagePath: string, apiKey: string): Promise<BBox[]> {
  const meta = await sharp(imagePath).metadata();
  const imgW = meta.width ?? 1920;
  const imgH = meta.height ?? 1080;

  const imageBuffer = await fs.promises.readFile(imagePath);
  const base64Data = imageBuffer.toString('base64');

  const genai = new GoogleGenAI({ apiKey });

  let responseText = '';
  try {
    const result = await genai.models.generateContent({
      model: 'gemini-2.0-flash',
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'image/jpeg', data: base64Data } },
            {
              text: `Identify all visible text, captions, watermarks, subtitles, and titles in this image. The image is ${imgW}x${imgH} pixels.\n\nReturn ONLY a JSON array with pixel coordinates — no markdown, no explanation:\n[{"x":10,"y":20,"w":200,"h":30},...]\n\nIf no text is present, return exactly: []`,
            },
          ],
        },
      ],
    });
    responseText = result.text ?? '';
  } catch (err) {
    structuredLog('warn', 'text_detection_failed', {
      detail: err instanceof Error ? err.message : String(err),
    });
    return [];
  }

  // Strip optional markdown code fence
  const jsonMatch = responseText.match(/\[[\s\S]*?\]/);
  if (!jsonMatch) return [];

  try {
    const regions = JSON.parse(jsonMatch[0]) as Array<{
      x: number;
      y: number;
      w: number;
      h: number;
    }>;
    return regions
      .filter(
        (r) =>
          typeof r.x === 'number' &&
          typeof r.y === 'number' &&
          typeof r.w === 'number' &&
          typeof r.h === 'number' &&
          r.w > 0 &&
          r.h > 0,
      )
      .map((r) => ({
        x: Math.max(0, Math.round(r.x)),
        y: Math.max(0, Math.round(r.y)),
        w: Math.min(imgW - Math.max(0, Math.round(r.x)), Math.round(r.w)),
        h: Math.min(imgH - Math.max(0, Math.round(r.y)), Math.round(r.h)),
      }));
  } catch {
    return [];
  }
}

function clampBox(b: BBox, imgW: number, imgH: number): BBox | null {
  const x = Math.max(0, b.x);
  const y = Math.max(0, b.y);
  const w = Math.min(imgW - x, b.w);
  const h = Math.min(imgH - y, b.h);
  if (w < 2 || h < 2) return null;
  return { x, y, w, h };
}

async function buildComposites(
  imagePath: string,
  boxes: BBox[],
  mode: 'blur' | 'fill',
  imgW: number,
  imgH: number,
): Promise<OverlayOptions[]> {
  const valid = boxes.map((b) => clampBox(b, imgW, imgH)).filter(Boolean) as BBox[];
  if (valid.length === 0) return [];

  if (mode === 'fill') {
    return valid.map((b) => ({
      input: {
        create: {
          width: b.w,
          height: b.h,
          channels: 3 as const,
          background: { r: 0, g: 0, b: 0 },
        },
      },
      left: b.x,
      top: b.y,
    }));
  }

  // blur: extract each region from the original file, blur, return as overlay
  const overlays = await Promise.all(
    valid.map(async (b) => {
      const blurred = await sharp(imagePath)
        .extract({ left: b.x, top: b.y, width: b.w, height: b.h })
        .blur(24)
        .toBuffer();
      return { input: blurred, left: b.x, top: b.y };
    }),
  );
  return overlays;
}

/**
 * Detect and redact faces, bodies (expanded face bbox heuristic), and
 * text regions in the given JPEG frame. Overwrites the file in-place.
 */
export async function redactFrame(
  imagePath: string,
  options: RedactOptions,
): Promise<RedactResult> {
  const meta = await sharp(imagePath).metadata();
  const imgW = meta.width ?? 1920;
  const imgH = meta.height ?? 1080;

  let faceBoxes: BBox[] = [];
  let bodyBoxes: BBox[] = [];
  let textBoxes: BBox[] = [];

  // Face detection — local SSD MobileNet v1 model (no API key required)
  if (options.faceMode !== 'none' || options.bodyMode !== 'none') {
    const detector = await loadFaceDetector();
    faceBoxes = await detector(imagePath);
  }

  // Body estimation: expand each face bbox to estimated full-person extent
  if (options.bodyMode !== 'none' && faceBoxes.length > 0) {
    bodyBoxes = faceBoxes.map((f) => expandFaceToBody(f, imgW, imgH));
  }

  // Text detection — Gemini Vision API (requires GEMINI_API_KEY env var)
  if (options.textMode !== 'none') {
    const apiKey = process.env.GEMINI_API_KEY;
    if (apiKey) {
      textBoxes = await detectTextRegions(imagePath, apiKey);
    }
  }

  // Build all composites from the original (pre-redaction) image in one pass
  const allComposites: OverlayOptions[] = [];

  if (options.bodyMode !== 'none' && bodyBoxes.length > 0) {
    allComposites.push(
      ...(await buildComposites(imagePath, bodyBoxes, options.bodyMode, imgW, imgH)),
    );
  }
  if (options.faceMode !== 'none' && faceBoxes.length > 0) {
    allComposites.push(
      ...(await buildComposites(imagePath, faceBoxes, options.faceMode, imgW, imgH)),
    );
  }
  if (options.textMode !== 'none' && textBoxes.length > 0) {
    allComposites.push(
      ...(await buildComposites(
        imagePath,
        textBoxes,
        options.textMode as 'blur' | 'fill',
        imgW,
        imgH,
      )),
    );
  }

  if (allComposites.length > 0) {
    const tmpPath = `${imagePath}.redact.tmp`;
    await sharp(imagePath)
      .composite(allComposites)
      .jpeg({ quality: 92 })
      .toFile(tmpPath);
    await fs.promises.rename(tmpPath, imagePath);
  }

  return {
    facesFound: faceBoxes.length,
    bodiesFound: bodyBoxes.length,
    textRegionsFound: textBoxes.length,
    applied: allComposites.length > 0,
  };
}
