import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { TMP_MEDIA_DIR, ensureMediaDirs } from './security.ts';

export type JobStatus = 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';

export interface ExtractionJobRow {
  id: string;
  session_hash: string;
  status: JobStatus;
  progress_pct: number;
  video_duration: number | null;
  frame_count: number;
  candidates_evaluated: number;
  rejected_exposure: number;
  rejected_blur: number;
  rejected_duplicate: number;
  error_code: string | null;
  created_at: string;
  expires_at: string;
}

export interface ExtractedFrameRow {
  id: string;
  job_id: string;
  file_name: string;
  timestamp_sec: number;
  sharpness_score: number;
  width: number;
  height: number;
  file_size_bytes: number;
}

ensureMediaDirs();
const DB_PATH = path.join(TMP_MEDIA_DIR, 'ephemeral_jobs.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS extraction_jobs (
    id TEXT PRIMARY KEY,
    session_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED')),
    progress_pct INTEGER NOT NULL DEFAULT 0,
    video_duration REAL,
    frame_count INTEGER NOT NULL DEFAULT 0,
    candidates_evaluated INTEGER NOT NULL DEFAULT 0,
    rejected_exposure INTEGER NOT NULL DEFAULT 0,
    rejected_blur INTEGER NOT NULL DEFAULT 0,
    rejected_duplicate INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_jobs_expires_at ON extraction_jobs (expires_at);
  CREATE INDEX IF NOT EXISTS idx_jobs_session ON extraction_jobs (session_hash);

  CREATE TABLE IF NOT EXISTS extracted_frames (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES extraction_jobs(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    timestamp_sec REAL NOT NULL,
    sharpness_score REAL NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    file_size_bytes INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_frames_job_id ON extracted_frames (job_id);
`);

const stmtInsertJob = db.prepare(`
  INSERT INTO extraction_jobs (
    id, session_hash, status, progress_pct, video_duration, frame_count,
    candidates_evaluated, rejected_exposure, rejected_blur, rejected_duplicate,
    error_code, created_at, expires_at
  ) VALUES (?, ?, ?, 0, ?, 0, 0, 0, 0, 0, NULL, ?, ?)
`);

const stmtGetJobByOwner = db.prepare(`
  SELECT * FROM extraction_jobs
  WHERE id = ? AND session_hash = ? AND expires_at > ?
`);

const stmtListJobsByOwner = db.prepare(`
  SELECT * FROM extraction_jobs
  WHERE session_hash = ? AND expires_at > ?
  ORDER BY created_at DESC
  LIMIT 10
`);

const stmtUpdateJobProgress = db.prepare(`
  UPDATE extraction_jobs
  SET status = ?, progress_pct = ?
  WHERE id = ?
`);

const stmtCompleteJob = db.prepare(`
  UPDATE extraction_jobs
  SET status = 'COMPLETED',
      progress_pct = 100,
      frame_count = ?,
      candidates_evaluated = ?,
      rejected_exposure = ?,
      rejected_blur = ?,
      rejected_duplicate = ?
  WHERE id = ?
`);

const stmtFailJob = db.prepare(`
  UPDATE extraction_jobs
  SET status = 'FAILED',
      progress_pct = 100,
      error_code = ?
  WHERE id = ?
`);

const stmtInsertFrame = db.prepare(`
  INSERT INTO extracted_frames (
    id, job_id, file_name, timestamp_sec, sharpness_score, width, height, file_size_bytes
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);

const stmtGetFramesForJob = db.prepare(`
  SELECT * FROM extracted_frames
  WHERE job_id = ?
  ORDER BY timestamp_sec ASC
`);

const stmtGetFrameByIdAndJob = db.prepare(`
  SELECT * FROM extracted_frames
  WHERE id = ? AND job_id = ?
`);

const stmtDeleteJobByOwner = db.prepare(`
  DELETE FROM extraction_jobs
  WHERE id = ? AND session_hash = ?
`);

const stmtFindExpiredJobs = db.prepare(`
  SELECT id FROM extraction_jobs
  WHERE expires_at <= ?
`);

const stmtDeleteExpiredJob = db.prepare(`
  DELETE FROM extraction_jobs
  WHERE id = ?
`);

export function createJobRecord(params: {
  id: string;
  sessionHash: string;
  videoDuration: number;
  createdAt: string;
  expiresAt: string;
}): void {
  stmtInsertJob.run(
    params.id,
    params.sessionHash,
    'QUEUED',
    params.videoDuration,
    params.createdAt,
    params.expiresAt,
  );
}

export function getJobForOwner(
  jobId: string,
  sessionHash: string,
): ExtractionJobRow | null {
  const nowIso = new Date().toISOString();
  const row = stmtGetJobByOwner.get(jobId, sessionHash, nowIso) as
    | ExtractionJobRow
    | undefined;
  return row ?? null;
}

export function listJobsForOwner(sessionHash: string): ExtractionJobRow[] {
  const nowIso = new Date().toISOString();
  return stmtListJobsByOwner.all(sessionHash, nowIso) as unknown as ExtractionJobRow[];
}

export function updateJobProgress(
  jobId: string,
  status: JobStatus,
  progressPct: number,
): void {
  stmtUpdateJobProgress.run(status, Math.max(0, Math.min(100, Math.round(progressPct))), jobId);
}

export function completeJobRecord(params: {
  jobId: string;
  frameCount: number;
  candidatesEvaluated: number;
  rejectedExposure: number;
  rejectedBlur: number;
  rejectedDuplicate: number;
}): void {
  stmtCompleteJob.run(
    params.frameCount,
    params.candidatesEvaluated,
    params.rejectedExposure,
    params.rejectedBlur,
    params.rejectedDuplicate,
    params.jobId,
  );
}

export function failJobRecord(jobId: string, errorCode: string): void {
  stmtFailJob.run(errorCode, jobId);
}

export function insertExtractedFrame(frame: ExtractedFrameRow): void {
  stmtInsertFrame.run(
    frame.id,
    frame.job_id,
    frame.file_name,
    frame.timestamp_sec,
    frame.sharpness_score,
    frame.width,
    frame.height,
    frame.file_size_bytes,
  );
}

export function getFramesForJob(jobId: string): ExtractedFrameRow[] {
  return stmtGetFramesForJob.all(jobId) as unknown as ExtractedFrameRow[];
}

export function getFrameByIdAndJob(
  frameId: string,
  jobId: string,
): ExtractedFrameRow | null {
  const row = stmtGetFrameByIdAndJob.get(frameId, jobId) as
    | ExtractedFrameRow
    | undefined;
  return row ?? null;
}

export function deleteJobForOwner(jobId: string, sessionHash: string): boolean {
  const result = stmtDeleteJobByOwner.run(jobId, sessionHash);
  return Number(result.changes) > 0;
}

export function getExpiredJobIds(): string[] {
  const nowIso = new Date().toISOString();
  const rows = stmtFindExpiredJobs.all(nowIso) as unknown as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

export function deleteExpiredJobRecord(jobId: string): void {
  stmtDeleteExpiredJob.run(jobId);
}
