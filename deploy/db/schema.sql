CREATE TYPE job_status AS ENUM ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED');

CREATE TABLE extraction_jobs (
    id              UUID PRIMARY KEY,
    session_hash    CHAR(64) NOT NULL,
    status          job_status NOT NULL DEFAULT 'QUEUED',
    progress_pct    SMALLINT NOT NULL DEFAULT 0,
    video_duration  REAL,
    frame_count     SMALLINT DEFAULT 0,
    error_code      VARCHAR(64),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at      TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_jobs_expires_at ON extraction_jobs (expires_at);
CREATE INDEX idx_jobs_session ON extraction_jobs (session_hash);

CREATE TABLE extracted_frames (
    id              UUID PRIMARY KEY,
    job_id          UUID NOT NULL REFERENCES extraction_jobs(id) ON DELETE CASCADE,
    file_name       VARCHAR(64) NOT NULL,
    timestamp_sec   REAL NOT NULL,
    sharpness_score REAL NOT NULL,
    width           INTEGER NOT NULL,
    height          INTEGER NOT NULL,
    file_size_bytes INTEGER NOT NULL
);

CREATE INDEX idx_frames_job_id ON extracted_frames (job_id);
