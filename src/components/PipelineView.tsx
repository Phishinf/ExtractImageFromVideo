const PIPELINE_STAGES = [
  {
    step: '01. Ingestion & Magic-Byte Gate',
    summary:
      'Multipart uploads (.mp4 and .mov up to 500 MB, 300s) are inspected for ISO BMFF ftyp container headers and verified via ffprobe before entering the queue.',
    detail: 'HTTP 415 on disguised executables or malformed streams',
  },
  {
    step: '02. Bounded Frame Sampling',
    summary:
      'FFmpeg decodes candidate frames at the configured sampling rate (default 3 fps) with showinfo timestamp tracking inside an isolated UUIDv4 working directory.',
    detail: 'Worker concurrency capped at 2 to prevent memory spikes',
  },
  {
    step: '03. Exposure & Contrast Filter',
    summary:
      'Candidate frames are converted to grayscale; frames with mean brightness below 20 or above 235, or standard deviation below 15, are discarded.',
    detail: 'Eliminates black frames, lens caps, and blown-out highlights',
  },
  {
    step: '04. Variance of Laplacian Scoring',
    summary:
      'Computes the 2D discrete Laplacian variance Var(∇² I_gray) across each candidate frame and discards motion-blurred captures below threshold.',
    detail: 'Default threshold 100.0 (configurable 20–500)',
  },
  {
    step: '05. Perceptual dHash & Sanitized Export',
    summary:
      'Surviving frames receive a 64-bit difference hash; clusters within Hamming distance <= 6 retain only the sharpest frame, exported as 4:4:4 Q95 JPEGs with EXIF/XMP/GPS stripped.',
    detail: 'Zero binary media stored in database; 30-minute TTL cleanup',
  },
];

const SCHEMA_SQL = `CREATE TYPE job_status AS ENUM ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED');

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

CREATE TABLE extracted_frames (
    id              UUID PRIMARY KEY,
    job_id          UUID NOT NULL REFERENCES extraction_jobs(id) ON DELETE CASCADE,
    file_name       VARCHAR(64) NOT NULL,
    timestamp_sec   REAL NOT NULL,
    sharpness_score REAL NOT NULL,
    width           INTEGER NOT NULL,
    height          INTEGER NOT NULL,
    file_size_bytes INTEGER NOT NULL
);`;

export function PipelineView() {
  return (
    <section className="mx-auto max-w-5xl space-y-10 py-4">
      <div className="max-w-2xl space-y-2">
        <h2 className="font-display text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
          Frame Extraction & Scoring Pipeline
        </h2>
        <p className="text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">
          Every uploaded video clip passes through a deterministic five-stage
          inspection pipeline designed to isolate crisp, properly exposed
          photographs while wiping temporary media automatically.
        </p>
      </div>

      <div className="divide-y divide-zinc-200 rounded-xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
        {PIPELINE_STAGES.map((stage) => (
          <div
            key={stage.step}
            className="grid gap-3 px-6 py-5 md:grid-cols-12 md:items-baseline"
          >
            <div className="md:col-span-4">
              <h3 className="font-display text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                {stage.step}
              </h3>
            </div>
            <div className="space-y-1 md:col-span-8">
              <p className="text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
                {stage.summary}
              </p>
              <p className="font-mono text-xs text-zinc-500 dark:text-zinc-400">
                {stage.detail}
              </p>
            </div>
          </div>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-3 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100">
            Network Segmentation & Hardening
          </h3>
          <dl className="divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
            <div className="flex justify-between gap-4 py-2.5">
              <dt className="text-zinc-500 dark:text-zinc-400">public-net</dt>
              <dd className="text-right font-mono text-xs text-zinc-900 dark:text-zinc-100">
                Port 443 TLS only · 80 → 443 redirect
              </dd>
            </div>
            <div className="flex justify-between gap-4 py-2.5">
              <dt className="text-zinc-500 dark:text-zinc-400">app-net</dt>
              <dd className="text-right font-mono text-xs text-zinc-900 dark:text-zinc-100">
                Internal bridge · Blocks outbound internet
              </dd>
            </div>
            <div className="flex justify-between gap-4 py-2.5">
              <dt className="text-zinc-500 dark:text-zinc-400">db-net</dt>
              <dd className="text-right font-mono text-xs text-zinc-900 dark:text-zinc-100">
                API + Worker + DB only · Isolated from proxy
              </dd>
            </div>
            <div className="flex justify-between gap-4 py-2.5">
              <dt className="text-zinc-500 dark:text-zinc-400">Containers</dt>
              <dd className="text-right font-mono text-xs text-zinc-900 dark:text-zinc-100">
                UID/GID 10001 · cap_drop ALL · read_only
              </dd>
            </div>
          </dl>
        </div>

        <div className="space-y-3 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100">
            Relational Metadata Schema
          </h3>
          <pre className="overflow-x-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3.5 font-mono text-xs leading-relaxed text-zinc-800 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300">
            {SCHEMA_SQL}
          </pre>
        </div>
      </div>
    </section>
  );
}
