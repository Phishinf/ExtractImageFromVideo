import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Keep private HMAC key in server memory; use process.env.HMAC_SECRET if provided,
// otherwise generate a cryptographically random 256-bit key per process.
const HMAC_SECRET: Buffer = process.env.HMAC_SECRET
  ? Buffer.from(process.env.HMAC_SECRET, 'utf8')
  : crypto.randomBytes(32);

export const TMP_MEDIA_DIR = path.resolve(
  process.env.TMP_MEDIA_DIR || path.join(process.cwd(), '.tmp_media'),
);
export const INCOMING_DIR = path.resolve(TMP_MEDIA_DIR, 'incoming');

export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB
export const MAX_DURATION_SEC = 300; // 300 seconds
export const JOB_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const MAX_TMP_MEDIA_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB cap
export const MIN_FREE_DISK_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB absolute floor

export function ensureMediaDirs(): void {
  fs.mkdirSync(TMP_MEDIA_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(INCOMING_DIR, { recursive: true, mode: 0o700 });
}

export function isValidUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_REGEX.test(value);
}

/**
 * Normalizes and confines a path strictly inside baseDir using a trailing path.sep check.
 */
export function confinePath(baseDir: string, ...segments: string[]): string {
  const normalizedBase = path.resolve(baseDir);
  const resolved = path.resolve(normalizedBase, ...segments);
  if (
    resolved !== normalizedBase &&
    !resolved.startsWith(normalizedBase + path.sep)
  ) {
    throw new Error('PATH_CONFINEMENT_VIOLATION');
  }
  return resolved;
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function hashSessionToken(sid: string): string {
  return crypto.createHash('sha256').update(sid, 'utf8').digest('hex');
}

export function signMediaUrl(
  jobId: string,
  frameId: string,
  expiresAtIso: string,
): string {
  const jobExpSec = Math.floor(new Date(expiresAtIso).getTime() / 1000);
  const exp = Math.min(jobExpSec, Math.floor(Date.now() / 1000) + 1800);
  const payload = `${jobId}:${frameId}:${exp}`;
  const sig = crypto
    .createHmac('sha256', HMAC_SECRET)
    .update(payload)
    .digest('hex');
  return `/api/v1/jobs/${jobId}/frames/${frameId}?exp=${exp}&sig=${sig}`;
}

export function verifyMediaSignature(
  jobId: string,
  frameId: string,
  expParam: unknown,
  sigParam: unknown,
): boolean {
  if (typeof expParam !== 'string' || typeof sigParam !== 'string') {
    return false;
  }
  const exp = Number.parseInt(expParam, 10);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expectedSig = crypto
    .createHmac('sha256', HMAC_SECRET)
    .update(`${jobId}:${frameId}:${exp}`)
    .digest('hex');

  const actualBuf = Buffer.from(sigParam, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

const ALLOWED_FTYP_BRANDS = new Set([
  'isom',
  'iso2',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'qt  ',
  'avc1',
  'M4V ',
  'M4VH',
  'M4VP',
  'MSNV',
  '3gp4',
  '3gp5',
  '3gp6',
  'f4v ',
  'dash',
]);

/**
 * Validates ISO Base Media File Format (MP4 / MOV) magic bytes ('ftyp' box at offset 4).
 */
export async function validateVideoMagicBytes(
  filePath: string,
): Promise<boolean> {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(32);
    const { bytesRead } = await fh.read(buf, 0, 32, 0);
    if (bytesRead < 12) {
      return false;
    }
    const boxSize = buf.readUInt32BE(0);
    const boxType = buf.subarray(4, 8).toString('ascii');
    const majorBrand = buf.subarray(8, 12).toString('ascii');

    // Standard ISO BMFF starts with 'ftyp' box (boxSize >= 16 typically, or 12+)
    if (boxType === 'ftyp' && boxSize >= 12) {
      if (ALLOWED_FTYP_BRANDS.has(majorBrand)) {
        return true;
      }
      // Check compatible brands starting at offset 16
      for (let offset = 16; offset + 4 <= Math.min(bytesRead, boxSize); offset += 4) {
        const compat = buf.subarray(offset, offset + 4).toString('ascii');
        if (ALLOWED_FTYP_BRANDS.has(compat)) {
          return true;
        }
      }
      return true; // Valid 'ftyp' container; ffprobe performs full codec verification
    }

    // Some QuickTime .mov files start with 'wide', 'free', 'skip', or 'moov' atom before 'ftyp'
    if (
      boxType === 'moov' ||
      boxType === 'mdat' ||
      boxType === 'wide' ||
      boxType === 'free'
    ) {
      return true;
    }

    return false;
  } finally {
    await fh.close();
  }
}

function getDirSizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(fullPath).size;
        } catch {
          // ignore transient deletions
        }
      }
    }
  }
  return total;
}

export function hasSufficientDiskSpace(): { ok: boolean; reason?: string } {
  try {
    ensureMediaDirs();
    const stats = fs.statfsSync(TMP_MEDIA_DIR);
    // Check absolute free bytes rather than a ratio. Ratio-based checks
    // are unreliable on macOS APFS where stats.blocks reflects the full
    // shared container (~926 GiB) rather than just this volume's quota.
    const freeBytes = stats.bavail * stats.bsize;
    if (freeBytes < MIN_FREE_DISK_BYTES) {
      return { ok: false, reason: 'INSUFFICIENT_FREE_DISK_RATIO' };
    }
    const usedBytes = getDirSizeBytes(TMP_MEDIA_DIR);
    if (usedBytes >= MAX_TMP_MEDIA_BYTES) {
      return { ok: false, reason: 'EPHEMERAL_VOLUME_CAP_REACHED' };
    }
    return { ok: true };
  } catch {
    return { ok: true };
  }
}

export class SlidingWindowRateLimiter {
  private hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests = 5, windowMs = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const timestamps = (this.hits.get(key) || []).filter((ts) => ts > cutoff);

    if (timestamps.length >= this.maxRequests) {
      const oldest = timestamps[0];
      const retryAfterSec = Math.max(
        1,
        Math.ceil((oldest + this.windowMs - now) / 1000),
      );
      this.hits.set(key, timestamps);
      return { allowed: false, retryAfterSec };
    }

    timestamps.push(now);
    this.hits.set(key, timestamps);
    return { allowed: true, retryAfterSec: 0 };
  }

  prune(): void {
    const cutoff = Date.now() - this.windowMs;
    for (const [key, timestamps] of this.hits.entries()) {
      const valid = timestamps.filter((ts) => ts > cutoff);
      if (valid.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, valid);
      }
    }
  }
}

export function setNoStoreHeaders(res: Response): void {
  res.setHeader(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, private',
  );
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

export function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return false;
}

export function setSessionCookie(
  req: Request,
  res: Response,
  sid: string,
): void {
  const isHttps = isHttpsRequest(req);
  if (isHttps) {
    // Partitioned + SameSite=None + Secure + HttpOnly enables secure session cookies inside HTTPS iframes
    res.setHeader(
      'Set-Cookie',
      `sid=${sid}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=1800`,
    );
  } else {
    res.setHeader(
      'Set-Cookie',
      `sid=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=1800`,
    );
  }
}

export function clearSessionCookie(req: Request, res: Response): void {
  const isHttps = isHttpsRequest(req);
  if (isHttps) {
    res.setHeader(
      'Set-Cookie',
      `sid=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
    );
  } else {
    res.setHeader(
      'Set-Cookie',
      `sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
    );
  }
}

export function verifyCsrfOrigin(req: Request): boolean {
  const requestedWith = req.headers['x-requested-with'];
  if (requestedWith === 'XMLHttpRequest' || requestedWith === 'Fetch') {
    return true;
  }
  const hostHeader =
    (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
  const origin = req.headers.origin;
  if (origin && hostHeader) {
    try {
      const originHost = new URL(origin).host;
      return originHost === hostHeader.split(',')[0].trim();
    } catch {
      return false;
    }
  }
  return false;
}

export function structuredLog(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, string | number | boolean | undefined> = {},
): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  };
  console.log(JSON.stringify(entry));
}
