import { EyeOff, Loader2, Scan } from 'lucide-react';
import type { ExtractionJob, FrameRedactState, RedactMode, RedactSettings } from '../types';

interface ModeButtonGroupProps {
  label: string;
  hint?: string;
  value: RedactMode;
  onChange: (mode: RedactMode) => void;
  disableFill?: boolean;
}

function ModeButtonGroup({ label, hint, value, onChange }: ModeButtonGroupProps) {
  const options: { mode: RedactMode; label: string }[] = [
    { mode: 'none', label: 'Off' },
    { mode: 'blur', label: 'Blur' },
    { mode: 'fill', label: 'Black' },
  ];

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-zinc-700 dark:text-zinc-300">{label}</span>
        {hint && <span className="text-zinc-400 dark:text-zinc-500">{hint}</span>}
      </div>
      <div
        role="group"
        aria-label={`${label} redaction mode`}
        className="flex items-center gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-800"
      >
        {options.map(({ mode, label: optLabel }) => (
          <button
            key={mode}
            type="button"
            onClick={() => onChange(mode)}
            className={`flex-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              value === mode
                ? 'bg-white text-zinc-900 shadow-xs dark:bg-zinc-900 dark:text-zinc-100'
                : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
            }`}
          >
            {optLabel}
          </button>
        ))}
      </div>
    </div>
  );
}

interface RedactionPanelProps {
  activeJob: ExtractionJob;
  settings: RedactSettings;
  onSettingsChange: (settings: RedactSettings) => void;
  frameRedactStates: Map<string, FrameRedactState>;
  selectedFrameIds: Set<string>;
  sortedFrameIds: string[];
  onRedactFrames: (frameIds: string[]) => void;
  geminiApiKeyAvailable: boolean;
}

export function RedactionPanel({
  activeJob,
  settings,
  onSettingsChange,
  frameRedactStates,
  selectedFrameIds,
  sortedFrameIds,
  onRedactFrames,
  geminiApiKeyAvailable,
}: RedactionPanelProps) {
  const pendingCount = sortedFrameIds.filter(
    (id) => frameRedactStates.get(id)?.status === 'pending',
  ).length;
  const isRedacting = pendingCount > 0;
  const hasActiveMode =
    settings.faceMode !== 'none' ||
    settings.bodyMode !== 'none' ||
    settings.textMode !== 'none';

  const targetIds =
    selectedFrameIds.size > 0 ? Array.from(selectedFrameIds) : sortedFrameIds;

  return (
    <div className="space-y-5 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
        <EyeOff className="h-4 w-4 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />
        <h2 className="font-display">Redaction</h2>
      </div>

      <div className="space-y-4">
        <ModeButtonGroup
          label="Faces"
          value={settings.faceMode}
          onChange={(m) => onSettingsChange({ ...settings, faceMode: m })}
        />
        <ModeButtonGroup
          label="Bodies"
          hint="From face position"
          value={settings.bodyMode}
          onChange={(m) => onSettingsChange({ ...settings, bodyMode: m })}
        />
        <ModeButtonGroup
          label="Text & Captions"
          hint={geminiApiKeyAvailable ? 'Gemini Vision' : 'Needs API key'}
          value={settings.textMode}
          onChange={(m) => onSettingsChange({ ...settings, textMode: m })}
        />
      </div>

      {!geminiApiKeyAvailable && settings.textMode !== 'none' && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-300">
          Text detection requires GEMINI_API_KEY to be set on the server.
        </p>
      )}

      {activeJob.status === 'COMPLETED' && (
        <div className="space-y-2">
          <button
            type="button"
            disabled={!hasActiveMode || isRedacting}
            onClick={() => onRedactFrames(targetIds)}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-zinc-900 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 whitespace-nowrap"
          >
            {isRedacting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                Redacting {pendingCount} frame{pendingCount !== 1 ? 's' : ''}…
              </>
            ) : (
              <>
                <Scan className="h-3.5 w-3.5" aria-hidden="true" />
                {selectedFrameIds.size > 0 && selectedFrameIds.size < sortedFrameIds.length
                  ? `Redact Selected (${selectedFrameIds.size})`
                  : `Redact All (${sortedFrameIds.length})`}
              </>
            )}
          </button>

          {!hasActiveMode && (
            <p className="text-center text-xs text-zinc-500 dark:text-zinc-400">
              Select at least one mode above.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
