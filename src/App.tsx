import {
  Archive,
  Check,
  Download,
  Film,
  Loader2,
  Maximize2,
  Moon,
  Play,
  SlidersHorizontal,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  FrameLightbox,
  formatBytes,
  formatTimestamp,
  normalizeSharpnessPct,
} from './components/FrameLightbox';
import { PipelineView } from './components/PipelineView';
import { RedactionPanel } from './components/RedactionPanel';
import { SecurityAuditView } from './components/SecurityAuditView';
import type {
  AppView,
  ExtractionJob,
  FrameRedactState,
  RedactSettings,
  SortMode,
  ThemeMode,
} from './types';

function readInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem('theme');
    if (saved === 'dark' || saved === 'light') {
      return saved;
    }
  } catch {
    // ignore storage access errors
  }
  return 'light';
}

function formatRemainingTtl(expiresAtIso: string, nowMs: number): string {
  const diffSec = Math.max(
    0,
    Math.floor((new Date(expiresAtIso).getTime() - nowMs) / 1000),
  );
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function mapErrorCodeToMessage(code: string | null | undefined): string {
  switch (code) {
    case 'UNSUPPORTED_MEDIA_TYPE':
      return 'Unsupported file format. Please upload a valid .mp4 or .mov video clip.';
    case 'CORRUPTED_OR_INVALID_STREAM':
      return 'Could not decode a valid video stream from this file.';
    case 'FFPROBE_NOT_AVAILABLE':
      return 'Server is missing ffmpeg/ffprobe. Install ffmpeg on the server and restart.';
    case 'VIDEO_DURATION_EXCEEDED':
      return 'Video exceeds the 300-second maximum duration limit.';
    case 'FILE_TOO_LARGE':
      return 'File exceeds the 500 MB maximum upload size.';
    case 'RATE_LIMIT_EXCEEDED':
      return 'Upload rate limit reached (5 uploads per minute). Please wait briefly and try again.';
    case 'INSUFFICIENT_FREE_DISK_RATIO':
    case 'EPHEMERAL_VOLUME_CAP_REACHED':
    case 'INSUFFICIENT_STORAGE':
      return 'Temporary media storage capacity reached. Please purge an existing job or retry shortly.';
    case 'NO_FRAMES_DECODED':
      return 'No decodable frames were found in this video clip.';
    default:
      return 'Video processing failed. Verify the clip format and try again.';
  }
}

export default function App() {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [view, setView] = useState<AppView>('workspace');
  const [activeJob, setActiveJob] = useState<ExtractionJob | null>(null);
  const [selectedFrameIds, setSelectedFrameIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [sortMode, setSortMode] = useState<SortMode>('timestamp');
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  const [maxFrames, setMaxFrames] = useState<number>(20);
  const [sharpnessThreshold, setSharpnessThreshold] = useState<number>(100);
  const [sampleFps, setSampleFps] = useState<number>(3);

  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [isStartingSample, setIsStartingSample] = useState<boolean>(false);
  const [isPurging, setIsPurging] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [brokenImages, setBrokenImages] = useState<Set<string>>(() => new Set());

  // Redaction state
  const [redactSettings, setRedactSettings] = useState<RedactSettings>({
    faceMode: 'blur',
    bodyMode: 'none',
    textMode: 'none',
  });
  const [frameRedactStates, setFrameRedactStates] = useState<
    Map<string, FrameRedactState>
  >(() => new Map());
  // Overridden image URLs after redaction (force browser cache-bust)
  const [redactedUrls, setRedactedUrls] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [geminiConfigured, setGeminiConfigured] = useState<boolean>(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Sync Tailwind dark class and non-sensitive theme preference
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      window.localStorage.setItem('theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  // Restore active job from HttpOnly session cookie (zero localStorage/sessionStorage usage)
  useEffect(() => {
    let cancelled = false;
    async function restoreSessionJob() {
      try {
        const res = await fetch('/api/v1/session/jobs', {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!res.ok) return;
        const data = (await res.json()) as { jobs?: ExtractionJob[] };
        if (!cancelled && data.jobs && data.jobs.length > 0) {
          setActiveJob(data.jobs[0]);
        }
      } catch {
        // ignore transient network errors on initial load
      }
    }
    void restoreSessionJob();
    return () => {
      cancelled = true;
    };
  }, []);

  // Load server config (Gemini key availability)
  useEffect(() => {
    fetch('/api/v1/config', { credentials: 'same-origin', cache: 'no-store' })
      .then((r) => r.json() as Promise<{ gemini_api_key_configured: boolean }>)
      .then((d) => setGeminiConfigured(d.gemini_api_key_configured))
      .catch(() => {});
  }, []);

  // Poll job progress while QUEUED or PROCESSING
  useEffect(() => {
    if (
      !activeJob ||
      (activeJob.status !== 'QUEUED' && activeJob.status !== 'PROCESSING')
    ) {
      return;
    }

    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/v1/jobs/${activeJob.job_id}`, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (res.status === 404) {
          if (!cancelled) {
            setActiveJob(null);
            setErrorMessage('Job expired or was purged from ephemeral storage.');
          }
          return;
        }
        if (!res.ok) return;
        const updated = (await res.json()) as ExtractionJob;
        if (!cancelled) {
          setActiveJob(updated);
          if (updated.status === 'FAILED') {
            setErrorMessage(mapErrorCodeToMessage(updated.error_code));
          }
        }
      } catch {
        // retry on next interval
      }
    };

    const timer = window.setInterval(() => {
      void poll();
    }, 900);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeJob?.job_id, activeJob?.status]);

  // Update TTL countdown every second while a job is active
  useEffect(() => {
    if (!activeJob) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (new Date(activeJob.expires_at).getTime() <= now) {
        setActiveJob(null);
        setSelectedFrameIds(new Set());
        setLightboxIndex(null);
        setNoticeMessage('Ephemeral session TTL elapsed. Media purged automatically.');
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeJob]);

  const sortedFrames = useMemo(() => {
    if (!activeJob?.frames) return [];
    const copy = [...activeJob.frames];
    if (sortMode === 'sharpness') {
      copy.sort((a, b) => b.sharpness_score - a.sharpness_score);
    } else {
      copy.sort((a, b) => a.timestamp_sec - b.timestamp_sec);
    }
    return copy;
  }, [activeJob?.frames, sortMode]);

  const maxSharpness = useMemo(() => {
    if (!sortedFrames.length) return 300;
    return Math.max(...sortedFrames.map((f) => f.sharpness_score));
  }, [sortedFrames]);

  const handleOpenFilePicker = useCallback(() => {
    setView('workspace');
    fileInputRef.current?.click();
  }, []);

  const uploadVideoFile = useCallback(
    (file: File) => {
      setErrorMessage(null);
      setNoticeMessage(null);

      const lowerName = file.name.toLowerCase();
      if (!lowerName.endsWith('.mp4') && !lowerName.endsWith('.mov')) {
        setErrorMessage('Only .mp4 and .mov video files are supported.');
        return;
      }
      if (file.size > 500 * 1024 * 1024) {
        setErrorMessage('File exceeds the 500 MB upload limit.');
        return;
      }

      const formData = new FormData();
      formData.append('file', file);
      formData.append('max_frames', String(maxFrames));
      formData.append('sharpness_threshold', String(sharpnessThreshold));
      formData.append('sample_fps', String(sampleFps));

      setUploadProgress(0);
      setSelectedFrameIds(new Set());
      setBrokenImages(new Set());
      setLightboxIndex(null);
      setFrameRedactStates(new Map());
      setRedactedUrls(new Map());

      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/v1/jobs', true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable) {
          setUploadProgress(Math.round((evt.loaded / evt.total) * 100));
        }
      };

      xhr.onload = () => {
        setUploadProgress(null);
        try {
          const payload = JSON.parse(xhr.responseText || '{}') as {
            job_id?: string;
            status?: ExtractionJob['status'];
            expires_at?: string;
            error?: string;
          };
          if (xhr.status === 202 && payload.job_id) {
            setActiveJob({
              job_id: payload.job_id,
              status: payload.status || 'QUEUED',
              progress_pct: 5,
              video_duration: null,
              frame_count: 0,
              candidates_evaluated: 0,
              rejected_exposure: 0,
              rejected_blur: 0,
              rejected_duplicate: 0,
              error_code: null,
              created_at: new Date().toISOString(),
              expires_at:
                payload.expires_at ||
                new Date(Date.now() + 30 * 60 * 1000).toISOString(),
              frames: [],
            });
          } else {
            setErrorMessage(mapErrorCodeToMessage(payload.error));
          }
        } catch {
          setErrorMessage('Unexpected server response during upload.');
        }
      };

      xhr.onerror = () => {
        setUploadProgress(null);
        setErrorMessage('Network interruption while uploading video.');
      };

      xhr.send(formData);
    },
    [maxFrames, sampleFps, sharpnessThreshold],
  );

  const handleRunSampleClip = useCallback(async () => {
    setErrorMessage(null);
    setNoticeMessage(null);
    setIsStartingSample(true);
    setSelectedFrameIds(new Set());
    setBrokenImages(new Set());
    setLightboxIndex(null);
    setFrameRedactStates(new Map());
    setRedactedUrls(new Map());

    try {
      const res = await fetch('/api/v1/jobs/sample', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          max_frames: maxFrames,
          sharpness_threshold: sharpnessThreshold,
          sample_fps: sampleFps,
        }),
      });

      const data = (await res.json()) as {
        job_id?: string;
        status?: ExtractionJob['status'];
        expires_at?: string;
        error?: string;
      };

      if (res.status === 202 && data.job_id) {
        setActiveJob({
          job_id: data.job_id,
          status: data.status || 'QUEUED',
          progress_pct: 5,
          video_duration: 6,
          frame_count: 0,
          candidates_evaluated: 0,
          rejected_exposure: 0,
          rejected_blur: 0,
          rejected_duplicate: 0,
          error_code: null,
          created_at: new Date().toISOString(),
          expires_at:
            data.expires_at ||
            new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          frames: [],
        });
      } else {
        setErrorMessage(mapErrorCodeToMessage(data.error));
      }
    } catch {
      setErrorMessage('Failed to start sample calibration extraction.');
    } finally {
      setIsStartingSample(false);
    }
  }, [maxFrames, sampleFps, sharpnessThreshold]);

  const handlePurgeNow = useCallback(async () => {
    if (!activeJob) return;
    setIsPurging(true);
    setErrorMessage(null);
    try {
      const res = await fetch(`/api/v1/jobs/${activeJob.job_id}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      if (res.ok || res.status === 404) {
        setActiveJob(null);
        setSelectedFrameIds(new Set());
        setBrokenImages(new Set());
        setLightboxIndex(null);
        setFrameRedactStates(new Map());
        setRedactedUrls(new Map());
        setNoticeMessage(
          'All source video, extracted JPEGs, database records, and session state have been purged.',
        );
      } else {
        setErrorMessage('Unable to complete purge request.');
      }
    } catch {
      setErrorMessage('Network error while purging session.');
    } finally {
      setIsPurging(false);
    }
  }, [activeJob]);

  const handleRedactFrames = useCallback(
    async (frameIds: string[]) => {
      if (!activeJob) return;
      const jobId = activeJob.job_id;

      // Mark all as pending
      setFrameRedactStates((prev) => {
        const next = new Map(prev);
        for (const id of frameIds) {
          if (next.get(id)?.status !== 'pending') {
            next.set(id, { status: 'pending' });
          }
        }
        return next;
      });

      // Process frames sequentially to avoid overloading the server
      for (const frameId of frameIds) {
        try {
          const res = await fetch(
            `/api/v1/jobs/${jobId}/frames/${frameId}/redact`,
            {
              method: 'POST',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: {
                'Content-Type': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
              },
              body: JSON.stringify({
                face_mode: redactSettings.faceMode,
                body_mode: redactSettings.bodyMode,
                text_mode: redactSettings.textMode,
              }),
            },
          );

          if (!res.ok) {
            setFrameRedactStates((prev) => {
              const next = new Map(prev);
              next.set(frameId, { status: 'error' });
              return next;
            });
            continue;
          }

          const data = (await res.json()) as {
            applied: boolean;
            faces_found: number;
            bodies_found: number;
            text_regions_found: number;
            url: string;
          };

          setFrameRedactStates((prev) => {
            const next = new Map(prev);
            next.set(frameId, {
              status: 'done',
              facesFound: data.faces_found,
              bodiesFound: data.bodies_found,
              textRegionsFound: data.text_regions_found,
            });
            return next;
          });

          if (data.url) {
            setRedactedUrls((prev) => {
              const next = new Map(prev);
              next.set(frameId, data.url);
              return next;
            });
          }
        } catch {
          setFrameRedactStates((prev) => {
            const next = new Map(prev);
            next.set(frameId, { status: 'error' });
            return next;
          });
        }
      }
    },
    [activeJob, redactSettings],
  );

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      uploadVideoFile(file);
    }
    e.target.value = '';
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      uploadVideoFile(file);
    }
  };

  const toggleSelectFrame = (frameId: string) => {
    setSelectedFrameIds((prev) => {
      const next = new Set(prev);
      if (next.has(frameId)) {
        next.delete(frameId);
      } else {
        next.add(frameId);
      }
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (!sortedFrames.length) return;
    if (selectedFrameIds.size === sortedFrames.length) {
      setSelectedFrameIds(new Set());
    } else {
      setSelectedFrameIds(new Set(sortedFrames.map((f) => f.frame_id)));
    }
  };

  const zipDownloadHref = useMemo(() => {
    if (!activeJob || activeJob.status !== 'COMPLETED' || !sortedFrames.length) {
      return null;
    }
    const base = `/api/v1/jobs/${activeJob.job_id}/download-zip`;
    if (
      selectedFrameIds.size > 0 &&
      selectedFrameIds.size < sortedFrames.length
    ) {
      return `${base}?frames=${Array.from(selectedFrameIds).join(',')}`;
    }
    return base;
  }, [activeJob, selectedFrameIds, sortedFrames.length]);

  const isProcessing =
    activeJob?.status === 'QUEUED' || activeJob?.status === 'PROCESSING';

  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-900 transition-colors dark:bg-zinc-950 dark:text-zinc-100">
      <input
        ref={fileInputRef}
        type="file"
        accept=".mp4,.mov,video/mp4,video/quicktime"
        onChange={handleFileChange}
        className="sr-only"
        aria-label="Select MP4 or MOV video file"
      />

      {/* Top Bar Contract: strictly 3 zones separated by gap-8 */}
      <header className="border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-8 px-6 py-4">
          <button
            type="button"
            onClick={() => setView('workspace')}
            className="font-display text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-600"
          >
            Sharp Frame Extractor
          </button>

          <nav
            aria-label="Primary sections"
            className="flex items-center gap-6 text-sm font-medium"
          >
            <button
              type="button"
              onClick={() => setView('workspace')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 ${
                view === 'workspace'
                  ? 'border-b-2 border-blue-700 text-zinc-900 dark:border-blue-500 dark:text-zinc-100'
                  : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
              }`}
            >
              Workspace
            </button>
            <button
              type="button"
              onClick={() => setView('pipeline')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 ${
                view === 'pipeline'
                  ? 'border-b-2 border-blue-700 text-zinc-900 dark:border-blue-500 dark:text-zinc-100'
                  : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
              }`}
            >
              Pipeline
            </button>
            <button
              type="button"
              onClick={() => setView('security')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 ${
                view === 'security'
                  ? 'border-b-2 border-blue-700 text-zinc-900 dark:border-blue-500 dark:text-zinc-100'
                  : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
              }`}
            >
              Security Audit
            </button>
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              onClick={handleOpenFilePicker}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-600 dark:bg-blue-600 dark:hover:bg-blue-500 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              Select Video
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1400px] px-6 py-6">
        {/* Sub-header workspace utility bar */}
        <div className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-zinc-200 pb-4 dark:border-zinc-800">
          <div className="space-y-0.5">
            <h1 className="font-display text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
              Ephemeral Video-to-JPEG Extraction
            </h1>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Extract crisp, properly exposed, deduplicated frames with
              30-minute automatic destruction.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {activeJob && (
              <>
                <span className="font-mono text-xs text-zinc-600 dark:text-zinc-400 whitespace-nowrap shrink-0">
                  Auto-purge in {formatRemainingTtl(activeJob.expires_at, nowMs)}
                </span>
                <button
                  type="button"
                  disabled={isPurging}
                  onClick={() => void handlePurgeNow()}
                  className="inline-flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-400 dark:hover:bg-red-950 whitespace-nowrap shrink-0"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {isPurging ? 'Purging...' : 'Purge Now'}
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() =>
                setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))
              }
              aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} mode`}
              className="inline-flex items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
            >
              {theme === 'light' ? (
                <>
                  <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                  Dark Mode
                </>
              ) : (
                <>
                  <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                  Light Mode
                </>
              )}
            </button>
          </div>
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="mb-6 flex items-center justify-between gap-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
          >
            <span>{errorMessage}</span>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="text-xs font-medium underline underline-offset-2 whitespace-nowrap shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {noticeMessage && (
          <div
            role="status"
            className="mb-6 flex items-center justify-between gap-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300"
          >
            <span>{noticeMessage}</span>
            <button
              type="button"
              onClick={() => setNoticeMessage(null)}
              className="text-xs font-medium underline underline-offset-2 whitespace-nowrap shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {view === 'pipeline' && <PipelineView />}
        {view === 'security' && <SecurityAuditView />}

        {view === 'workspace' && (
          <div className="grid gap-8 lg:grid-cols-12 lg:items-start">
            {/* Left Control Column */}
            <aside className="space-y-6 lg:col-span-4">
              {/* Drag-and-Drop Ingestion Box */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                className={`rounded-xl border p-6 transition-colors ${
                  isDragging
                    ? 'border-blue-600 bg-blue-50/70 dark:border-blue-500 dark:bg-blue-950/30'
                    : 'border-dashed border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-900'
                }`}
              >
                <div className="flex flex-col items-start gap-4">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-700 dark:border-zinc-800 dark:bg-zinc-800 dark:text-zinc-300">
                    <Film className="h-5 w-5" aria-hidden="true" />
                  </div>

                  <div className="space-y-1">
                    <h2 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100">
                      Upload Video Clip
                    </h2>
                    <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                      Drag and drop an .mp4 or .mov clip here, or browse from
                      disk. Maximum 500 MB and 300 seconds.
                    </p>
                  </div>

                  {uploadProgress !== null && (
                    <div className="w-full space-y-1.5">
                      <div className="flex justify-between font-mono text-xs text-zinc-600 dark:text-zinc-400">
                        <span>Uploading clip</span>
                        <span>{uploadProgress}%</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
                        <div
                          className="h-full bg-blue-700 transition-transform duration-150 dark:bg-blue-500"
                          style={{ width: `${uploadProgress}%` }}
                        />
                      </div>
                    </div>
                  )}

                  <div className="flex w-full flex-wrap items-center gap-2.5 pt-1">
                    <button
                      type="button"
                      disabled={uploadProgress !== null || isProcessing}
                      onClick={handleOpenFilePicker}
                      className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-zinc-900 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 whitespace-nowrap"
                    >
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                      Choose File
                    </button>

                    <button
                      type="button"
                      disabled={
                        isStartingSample ||
                        uploadProgress !== null ||
                        isProcessing
                      }
                      onClick={() => void handleRunSampleClip()}
                      className="inline-flex items-center justify-center gap-2 rounded-lg border border-zinc-300 bg-white px-3.5 py-2.5 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800 whitespace-nowrap"
                    >
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      {isStartingSample ? 'Generating...' : 'Try Sample Clip'}
                    </button>
                  </div>
                </div>
              </div>

              {/* Extraction Parameters */}
              <div className="space-y-5 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
                <div className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  <SlidersHorizontal
                    className="h-4 w-4 text-zinc-500 dark:text-zinc-400"
                    aria-hidden="true"
                  />
                  <h2 className="font-display">Extraction Parameters</h2>
                </div>

                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <label
                        htmlFor="max-frames-range"
                        className="font-medium text-zinc-700 dark:text-zinc-300"
                      >
                        Max Output Frames
                      </label>
                      <span className="font-mono text-zinc-900 dark:text-zinc-100">
                        {maxFrames}
                      </span>
                    </div>
                    <input
                      id="max-frames-range"
                      type="range"
                      min={1}
                      max={50}
                      step={1}
                      value={maxFrames}
                      onChange={(e) => setMaxFrames(Number(e.target.value))}
                      className="w-full accent-blue-700 dark:accent-blue-500"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <label
                        htmlFor="sharpness-range"
                        className="font-medium text-zinc-700 dark:text-zinc-300"
                      >
                        Laplacian Sharpness Floor
                      </label>
                      <span className="font-mono text-zinc-900 dark:text-zinc-100">
                        {sharpnessThreshold}
                      </span>
                    </div>
                    <input
                      id="sharpness-range"
                      type="range"
                      min={20}
                      max={500}
                      step={10}
                      value={sharpnessThreshold}
                      onChange={(e) =>
                        setSharpnessThreshold(Number(e.target.value))
                      }
                      className="w-full accent-blue-700 dark:accent-blue-500"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <label
                        htmlFor="fps-range"
                        className="font-medium text-zinc-700 dark:text-zinc-300"
                      >
                        Sampling Rate (fps)
                      </label>
                      <span className="font-mono text-zinc-900 dark:text-zinc-100">
                        {sampleFps} fps
                      </span>
                    </div>
                    <input
                      id="fps-range"
                      type="range"
                      min={1}
                      max={10}
                      step={1}
                      value={sampleFps}
                      onChange={(e) => setSampleFps(Number(e.target.value))}
                      className="w-full accent-blue-700 dark:accent-blue-500"
                    />
                  </div>
                </div>
              </div>

              {/* Active Job Status & Filter Breakdown */}
              {activeJob && (
                <div className="space-y-4 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
                  <div className="flex items-center justify-between">
                    <h2 className="font-display text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      Job Summary
                    </h2>
                    <span
                      className={`font-mono text-xs font-medium ${
                        activeJob.status === 'COMPLETED'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : activeJob.status === 'FAILED'
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-blue-700 dark:text-blue-400'
                      }`}
                    >
                      {activeJob.status} · {activeJob.progress_pct}%
                    </span>
                  </div>

                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
                    <div
                      className={`h-full transition-all duration-200 ${
                        activeJob.status === 'COMPLETED'
                          ? 'bg-emerald-600 dark:bg-emerald-500'
                          : activeJob.status === 'FAILED'
                            ? 'bg-red-600 dark:bg-red-500'
                            : 'bg-blue-700 dark:bg-blue-500'
                      }`}
                      style={{ width: `${activeJob.progress_pct}%` }}
                    />
                  </div>

                  <dl className="divide-y divide-zinc-100 text-xs dark:divide-zinc-800">
                    <div className="flex justify-between py-2">
                      <dt className="text-zinc-500 dark:text-zinc-400">
                        Source Duration
                      </dt>
                      <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                        {activeJob.video_duration !== null
                          ? `${activeJob.video_duration.toFixed(1)}s`
                          : '—'}
                      </dd>
                    </div>
                    <div className="flex justify-between py-2">
                      <dt className="text-zinc-500 dark:text-zinc-400">
                        Candidates Sampled
                      </dt>
                      <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                        {activeJob.candidates_evaluated}
                      </dd>
                    </div>
                    <div className="flex justify-between py-2">
                      <dt className="text-zinc-500 dark:text-zinc-400">
                        Rejected (Exposure / Flat)
                      </dt>
                      <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                        {activeJob.rejected_exposure}
                      </dd>
                    </div>
                    <div className="flex justify-between py-2">
                      <dt className="text-zinc-500 dark:text-zinc-400">
                        Rejected (Motion Blur)
                      </dt>
                      <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                        {activeJob.rejected_blur}
                      </dd>
                    </div>
                    <div className="flex justify-between py-2">
                      <dt className="text-zinc-500 dark:text-zinc-400">
                        Rejected (Perceptual Duplicate)
                      </dt>
                      <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                        {activeJob.rejected_duplicate}
                      </dd>
                    </div>
                    <div className="flex justify-between pt-2">
                      <dt className="font-medium text-zinc-900 dark:text-zinc-100">
                        Sharp JPEGs Exported
                      </dt>
                      <dd className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                        {activeJob.frame_count}
                      </dd>
                    </div>
                  </dl>
                </div>
              )}
              {/* Redaction Panel — shown when job is completed */}
              {activeJob?.status === 'COMPLETED' && sortedFrames.length > 0 && (
                <RedactionPanel
                  activeJob={activeJob}
                  settings={redactSettings}
                  onSettingsChange={setRedactSettings}
                  frameRedactStates={frameRedactStates}
                  selectedFrameIds={selectedFrameIds}
                  sortedFrameIds={sortedFrames.map((f) => f.frame_id)}
                  onRedactFrames={(ids) => void handleRedactFrames(ids)}
                  geminiApiKeyAvailable={geminiConfigured}
                />
              )}
            </aside>

            {/* Right Contact Sheet Grid */}
            <section className="space-y-5 lg:col-span-8">
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-200 bg-white px-5 py-3.5 dark:border-zinc-800 dark:bg-zinc-900">
                <div className="flex items-center gap-3 text-sm">
                  <span className="font-display font-semibold text-zinc-900 dark:text-zinc-100">
                    Extracted Contact Sheet
                  </span>
                  {activeJob?.status === 'COMPLETED' && (
                    <>
                      <span aria-hidden="true" className="text-zinc-400">
                        ·
                      </span>
                      <span className="font-mono text-xs text-zinc-600 dark:text-zinc-400">
                        {sortedFrames.length} frames
                        {selectedFrameIds.size > 0
                          ? ` (${selectedFrameIds.size} selected)`
                          : ''}
                      </span>
                    </>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <div
                    role="group"
                    aria-label="Sort extracted frames"
                    className="flex items-center gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-800"
                  >
                    <button
                      type="button"
                      onClick={() => setSortMode('timestamp')}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                        sortMode === 'timestamp'
                          ? 'bg-white text-zinc-900 shadow-xs dark:bg-zinc-900 dark:text-zinc-100'
                          : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
                      }`}
                    >
                      Timestamp
                    </button>
                    <button
                      type="button"
                      onClick={() => setSortMode('sharpness')}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                        sortMode === 'sharpness'
                          ? 'bg-white text-zinc-900 shadow-xs dark:bg-zinc-900 dark:text-zinc-100'
                          : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
                      }`}
                    >
                      Sharpness
                    </button>
                  </div>

                  {sortedFrames.length > 0 && (
                    <button
                      type="button"
                      onClick={toggleSelectAll}
                      className="rounded-lg border border-zinc-200 px-3 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
                    >
                      {selectedFrameIds.size === sortedFrames.length
                        ? 'Clear Selection'
                        : 'Select All'}
                    </button>
                  )}

                  {zipDownloadHref && (
                    <a
                      href={zipDownloadHref}
                      download
                      className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-600 dark:bg-blue-600 dark:hover:bg-blue-500 whitespace-nowrap shrink-0"
                    >
                      <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                      {selectedFrameIds.size > 0 &&
                      selectedFrameIds.size < sortedFrames.length
                        ? `Download Selected (${selectedFrameIds.size})`
                        : 'Download All (.zip)'}
                    </a>
                  )}
                </div>
              </div>

              {/* Loading Skeleton State */}
              {isProcessing && (
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-3">
                  {Array.from({ length: 6 }).map((_, idx) => (
                    <div
                      key={idx}
                      className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
                    >
                      <div className="aspect-video w-full animate-pulse bg-zinc-200 dark:bg-zinc-800" />
                      <div className="space-y-2 p-4">
                        <div className="h-3.5 w-2/3 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
                        <div className="h-3 w-1/2 animate-pulse rounded bg-zinc-100 dark:bg-zinc-800/70" />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Empty / Initial State */}
              {!activeJob && (
                <div className="flex min-h-[420px] flex-col items-center justify-center rounded-xl border border-zinc-200 bg-white px-6 py-16 text-center dark:border-zinc-800 dark:bg-zinc-900">
                  <div className="max-w-md space-y-4">
                    <h3 className="font-display text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                      No active extraction job
                    </h3>
                    <p className="text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">
                      Upload an .mp4 or .mov clip to inspect candidate frames,
                      filter out motion blur and poor exposure, deduplicate
                      similar shots, and export sanitized JPEGs.
                    </p>
                    <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                      <button
                        type="button"
                        onClick={handleOpenFilePicker}
                        className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-blue-600 dark:bg-blue-600 dark:hover:bg-blue-500 whitespace-nowrap"
                      >
                        <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                        Select Video File
                      </button>
                      <button
                        type="button"
                        disabled={isStartingSample}
                        onClick={() => void handleRunSampleClip()}
                        className="inline-flex items-center gap-2 rounded-lg border border-zinc-300 bg-white px-4 py-2.5 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800 whitespace-nowrap"
                      >
                        <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        {isStartingSample
                          ? 'Running Calibration...'
                          : 'Run Sample Calibration Clip'}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Completed with 0 surviving frames */}
              {activeJob?.status === 'COMPLETED' &&
                sortedFrames.length === 0 && (
                  <div className="flex min-h-[320px] flex-col items-center justify-center rounded-xl border border-zinc-200 bg-white px-6 py-12 text-center dark:border-zinc-800 dark:bg-zinc-900">
                    <div className="max-w-md space-y-2">
                      <h3 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100">
                        No frames cleared the sharpness threshold
                      </h3>
                      <p className="text-sm text-zinc-600 dark:text-zinc-400">
                        {activeJob.candidates_evaluated} candidate frames were
                        evaluated, but none met the current Laplacian threshold (
                        {sharpnessThreshold}). Lower the sharpness floor and
                        upload again.
                      </p>
                    </div>
                  </div>
                )}

              {/* Populated Frame Grid */}
              {activeJob?.status === 'COMPLETED' && sortedFrames.length > 0 && (
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-3">
                  {sortedFrames.map((frame, index) => {
                    const isSelected = selectedFrameIds.has(frame.frame_id);
                    const isBroken = brokenImages.has(frame.frame_id);
                    const normalizedPct = normalizeSharpnessPct(
                      frame.sharpness_score,
                      maxSharpness,
                      sharpnessThreshold,
                    );
                    const redactState = frameRedactStates.get(frame.frame_id);
                    const imageUrl =
                      redactedUrls.get(frame.frame_id) ?? frame.download_url;

                    return (
                      <article
                        key={frame.frame_id}
                        className={`group overflow-hidden rounded-xl border bg-white transition-colors dark:bg-zinc-900 ${
                          isSelected
                            ? 'border-blue-600 ring-1 ring-blue-600 dark:border-blue-500 dark:ring-blue-500'
                            : 'border-zinc-200 dark:border-zinc-800'
                        }`}
                      >
                        <div className="relative aspect-video w-full overflow-hidden bg-zinc-100 dark:bg-zinc-950">
                          {!isBroken ? (
                            <img
                              src={imageUrl}
                              alt={`Sharp frame at ${formatTimestamp(frame.timestamp_sec)}`}
                              loading="lazy"
                              referrerPolicy="no-referrer"
                              onClick={() => setLightboxIndex(index)}
                              onError={() =>
                                setBrokenImages((prev) => {
                                  const next = new Set(prev);
                                  next.add(frame.frame_id);
                                  return next;
                                })
                              }
                              className="h-full w-full cursor-pointer object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                            />
                          ) : (
                            <div className="flex h-full w-full flex-col items-center justify-center px-4 text-center">
                              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400">
                                Preview expired or unavailable
                              </span>
                            </div>
                          )}

                          <button
                            type="button"
                            onClick={() => toggleSelectFrame(frame.frame_id)}
                            aria-label={
                              isSelected
                                ? `Deselect ${frame.file_name}`
                                : `Select ${frame.file_name}`
                            }
                            aria-pressed={isSelected}
                            className={`absolute left-2.5 top-2.5 inline-flex h-8 w-8 items-center justify-center rounded-lg border transition-colors ${
                              isSelected
                                ? 'border-blue-600 bg-blue-600 text-white'
                                : 'border-white/40 bg-zinc-950/60 text-transparent hover:border-white hover:bg-zinc-950/80'
                            }`}
                          >
                            <Check className="h-4 w-4" aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            onClick={() => setLightboxIndex(index)}
                            aria-label={`Inspect ${frame.file_name} full screen`}
                            className="absolute right-2.5 top-2.5 inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/25 bg-zinc-950/60 text-white transition-colors hover:bg-zinc-950/85"
                          >
                            <Maximize2
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                          </button>

                          {/* Redaction status badge */}
                          {redactState?.status === 'pending' && (
                            <div className="absolute bottom-2 right-2 flex items-center gap-1 rounded-md bg-zinc-950/80 px-2 py-1">
                              <Loader2 className="h-3 w-3 animate-spin text-blue-400" aria-hidden="true" />
                              <span className="font-mono text-[10px] text-blue-300">Redacting…</span>
                            </div>
                          )}
                          {redactState?.status === 'done' && (
                            <div className="absolute bottom-2 right-2 flex items-center gap-1 rounded-md bg-emerald-900/80 px-2 py-1">
                              <span className="font-mono text-[10px] text-emerald-300">
                                {[
                                  redactState.facesFound
                                    ? `${redactState.facesFound}f`
                                    : '',
                                  redactState.textRegionsFound
                                    ? `${redactState.textRegionsFound}t`
                                    : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ') || 'Redacted'}
                              </span>
                            </div>
                          )}
                          {redactState?.status === 'error' && (
                            <div className="absolute bottom-2 right-2 flex items-center gap-1 rounded-md bg-red-900/80 px-2 py-1">
                              <span className="font-mono text-[10px] text-red-300">Failed</span>
                            </div>
                          )}
                        </div>

                        <div className="flex items-center justify-between gap-3 px-4 py-3">
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-2 font-mono text-xs font-medium text-zinc-900 dark:text-zinc-100">
                              <span>{formatTimestamp(frame.timestamp_sec)}</span>
                              <span
                                aria-hidden="true"
                                className="text-zinc-400 dark:text-zinc-600"
                              >
                                ·
                              </span>
                              <span>Sharpness {normalizedPct}%</span>
                            </div>
                            <div className="flex items-center gap-2 font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                              <span>
                                {frame.width}×{frame.height}
                              </span>
                              <span
                                aria-hidden="true"
                                className="text-zinc-300 dark:text-zinc-700"
                              >
                                ·
                              </span>
                              <span>{formatBytes(frame.file_size_bytes)}</span>
                            </div>
                          </div>

                          <a
                            href={imageUrl}
                            download={`sharp_${frame.file_name}`}
                            aria-label={`Download ${frame.file_name}`}
                            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-200 text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-white"
                          >
                            <Download className="h-4 w-4" aria-hidden="true" />
                          </a>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}
      </main>

      {lightboxIndex !== null && sortedFrames.length > 0 && (
        <FrameLightbox
          frames={sortedFrames}
          activeIndex={lightboxIndex}
          sharpnessThreshold={sharpnessThreshold}
          maxSharpness={maxSharpness}
          onClose={() => setLightboxIndex(null)}
          onNavigate={setLightboxIndex}
        />
      )}
    </div>
  );
}
