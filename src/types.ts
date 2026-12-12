export type JobStatus = 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';

export interface ExtractedFrame {
  frame_id: string;
  file_name: string;
  timestamp_sec: number;
  sharpness_score: number;
  width: number;
  height: number;
  file_size_bytes: number;
  download_url: string;
}

export interface ExtractionJob {
  job_id: string;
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
  frames: ExtractedFrame[];
}

export type AppView = 'workspace' | 'pipeline' | 'security';
export type SortMode = 'timestamp' | 'sharpness';
export type ThemeMode = 'light' | 'dark';
export type RedactMode = 'none' | 'blur' | 'fill';

export interface RedactSettings {
  faceMode: RedactMode;
  bodyMode: RedactMode;
  textMode: RedactMode;
}

export interface FrameRedactState {
  status: 'idle' | 'pending' | 'done' | 'error';
  facesFound?: number;
  bodiesFound?: number;
  textRegionsFound?: number;
  url?: string; // updated URL after redaction
}
