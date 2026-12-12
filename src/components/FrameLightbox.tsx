import { ChevronLeft, ChevronRight, Download, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ExtractedFrame } from '../types';

interface FrameLightboxProps {
  frames: ExtractedFrame[];
  activeIndex: number;
  sharpnessThreshold: number;
  maxSharpness: number;
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
}

export function normalizeSharpnessPct(
  score: number,
  maxScore: number,
  threshold: number,
): number {
  const ceiling = Math.max(maxScore, threshold * 2, 300);
  const pct = Math.round((score / ceiling) * 100);
  return Math.max(1, Math.min(100, pct));
}

export function formatTimestamp(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${secs.toFixed(2).padStart(5, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function FrameLightbox({
  frames,
  activeIndex,
  sharpnessThreshold,
  maxSharpness,
  onClose,
  onNavigate,
}: FrameLightboxProps) {
  const frame = frames[activeIndex];
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [activeIndex, frame?.frame_id]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowLeft' && activeIndex > 0) {
        onNavigate(activeIndex - 1);
      } else if (e.key === 'ArrowRight' && activeIndex < frames.length - 1) {
        onNavigate(activeIndex + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, frames.length, onClose, onNavigate]);

  if (!frame) return null;

  const normalizedPct = normalizeSharpnessPct(
    frame.sharpness_score,
    maxSharpness,
    sharpnessThreshold,
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/90 p-4 sm:p-8"
      role="dialog"
      aria-modal="true"
      aria-label={`Inspect ${frame.file_name}`}
      onClick={onClose}
    >
      <div
        className="relative flex w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="flex items-center gap-3 text-sm">
            <span className="font-mono font-medium text-zinc-100">
              Frame {activeIndex + 1} of {frames.length}
            </span>
            <span aria-hidden="true" className="text-zinc-600">
              ·
            </span>
            <span className="font-mono text-zinc-400">
              {formatTimestamp(frame.timestamp_sec)}
            </span>
            <span aria-hidden="true" className="text-zinc-600">
              ·
            </span>
            <span className="font-mono text-zinc-400">
              {frame.width}×{frame.height}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <a
              href={frame.download_url}
              download={`sharp_${frame.file_name}`}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-500 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Download JPEG
            </a>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close frame viewer"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-700 text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="relative flex min-h-[360px] items-center justify-center bg-zinc-950 p-4 sm:min-h-[520px]">
          {activeIndex > 0 && (
            <button
              type="button"
              onClick={() => onNavigate(activeIndex - 1)}
              aria-label="Previous frame"
              className="absolute left-3 top-1/2 z-10 inline-flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900/90 text-zinc-100 transition-colors hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-blue-500"
            >
              <ChevronLeft className="h-5 w-5" aria-hidden="true" />
            </button>
          )}

          {!imgError ? (
            <img
              src={frame.download_url}
              alt={`Extracted frame at ${formatTimestamp(frame.timestamp_sec)}`}
              referrerPolicy="no-referrer"
              onError={() => setImgError(true)}
              className="max-h-[68vh] w-auto rounded object-contain"
            />
          ) : (
            <div className="flex h-64 w-full max-w-lg flex-col items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 px-6 text-center">
              <p className="text-sm font-medium text-zinc-200">
                Frame preview unavailable
              </p>
              <p className="mt-1 text-xs text-zinc-400">
                The signed URL may have expired or the session was purged.
              </p>
            </div>
          )}

          {activeIndex < frames.length - 1 && (
            <button
              type="button"
              onClick={() => onNavigate(activeIndex + 1)}
              aria-label="Next frame"
              className="absolute right-3 top-1/2 z-10 inline-flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900/90 text-zinc-100 transition-colors hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-blue-500"
            >
              <ChevronRight className="h-5 w-5" aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-zinc-800 px-5 py-3 text-xs text-zinc-400">
          <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
            <span>Sharpness {normalizedPct}%</span>
            <span aria-hidden="true" className="text-zinc-600">
              ·
            </span>
            <span>Laplacian Var {frame.sharpness_score.toFixed(1)}</span>
            <span aria-hidden="true" className="text-zinc-600">
              ·
            </span>
            <span>Size {formatBytes(frame.file_size_bytes)}</span>
          </div>
          <span>EXIF, XMP, and GPS metadata stripped · JPEG 4:4:4 Q95</span>
        </div>
      </div>
    </div>
  );
}
