import React, { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle, CheckCircle2, FileVideo, Loader2, Upload, XCircle } from 'lucide-react';
import { useStudioData } from '../hooks/useStudioData';
import { formatBytes } from '../utils/formatters';

const ALLOWED_EXTENSIONS = ['.mp4', '.mov', '.mkv', '.webm', '.m4v'];

export function VideoUploadPage() {
  const {
    serverHealth,
    activeUploads,
    automationSettings,
    autoPipelineJobs,
    youtubeAccounts,
    startVideoUpload,
    cancelVideoUpload,
    dismissUploadItem,
  } = useStudioData();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [dragActive, setDragActive] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [startingUpload, setStartingUpload] = useState(false);
  const [autoStartEnabled, setAutoStartEnabled] = useState(true);

  const maxUploadMb = serverHealth?.maxUploadSizeMb ?? 2048;
  const maxUploadBytes = maxUploadMb * 1024 * 1024;
  const effectiveAutoProcess = autoStartEnabled && (automationSettings?.autoProcessOnUpload ?? true);
  const autoPublishOn = automationSettings?.autoPublishEnabled !== false;
  const splitMode = automationSettings?.splitMode === 'ai_highlights' ? 'ai_highlights' : 'sequential';
  const seqSeconds = automationSettings?.sequentialClipSeconds ?? 60;
  const splitUntilEnd = automationSettings?.splitUntilEnd !== false;
  const unlimitedDaily = automationSettings?.unlimitedDailyPublish !== false;
  const maxClipsPerVideo = automationSettings?.maxClipsPerVideo ?? 60;
  const dailyLimit = automationSettings?.dailyLimit ?? 100;
  const hasConnectedYouTube = youtubeAccounts.some((a) => a.status === 'connected');

  const validateAndSelect = (file: File | undefined) => {
    setValidationError(null);
    if (!file) return;

    const lower = file.name.toLowerCase();
    const hasValidExt = ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext));
    if (!hasValidExt) {
      setSelectedFile(null);
      setValidationError(
        `Unsupported file format for "${file.name}". Please select an MP4, MOV, MKV, WEBM, or M4V video.`
      );
      return;
    }

    if (file.size <= 0) {
      setSelectedFile(null);
      setValidationError('Selected file is empty (0 bytes).');
      return;
    }

    if (file.size > maxUploadBytes) {
      setSelectedFile(null);
      setValidationError(
        `File size (${formatBytes(file.size)}) exceeds the ${maxUploadMb} MB server limit.`
      );
      return;
    }

    setSelectedFile(file);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    validateAndSelect(file);
  };

  const handleStartUpload = async () => {
    if (!selectedFile) return;
    setValidationError(null);
    setStartingUpload(true);
    const fileToUpload = selectedFile;
    setSelectedFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    try {
      await startVideoUpload(fileToUpload, { autoStart: autoStartEnabled });
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setStartingUpload(false);
    }
  };

  return (
    <div className="space-y-8 max-w-4xl">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
            Upload Source Video
          </h2>
          <p className="text-sm text-slate-400">
            {splitMode === 'sequential'
              ? `Upload once — ClipForge AI automatically splits your full video sequentially every ${seqSeconds}s (0–${seqSeconds}, ${seqSeconds}–${seqSeconds * 2}...), edits each clip into 9:16 1080×1920 with subtitles, generates metadata, and publishes them back-to-back to YouTube.`
              : 'Upload once — ClipForge AI automatically transcribes speech, selects highlights, reframes to 9:16 1080×1920, burns highlighted subtitles, generates metadata, and publishes each Short to YouTube on the server even if you close this window.'}
          </p>
        </div>
        <Link
          to="/settings"
          className="text-xs font-medium text-blue-400 hover:text-blue-300 whitespace-nowrap shrink-0"
        >
          Configure Automation Rules
        </Link>
      </div>

      {/* Mode Summary Bar */}
      <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-4 space-y-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-0.5 text-xs">
            <p className="font-medium text-white">
              {effectiveAutoProcess
                ? splitMode === 'sequential'
                  ? `Full Auto-Pipeline Enabled (Sequential ${seqSeconds}s Split → Edit → Back-to-Back YouTube)`
                  : 'Full Auto-Pipeline Enabled (Upload → AI Highlights → Subtitles → YouTube Publishing)'
                : 'Manual Inspect-Only Mode'}
            </p>
            <p className="text-slate-400">
              {splitMode === 'sequential'
                ? splitUntilEnd
                  ? `0–${seqSeconds}s intervals until end`
                  : `Up to ${maxClipsPerVideo} clips (${seqSeconds}s each)`
                : `Max ${maxClipsPerVideo} highlights · ${automationSettings?.minClipDuration ?? 30}–${automationSettings?.maxClipDuration ?? 60}s`}{' '}
              · Auto-publish: {autoPublishOn ? `ON (${automationSettings?.defaultVisibility ?? 'public'})` : 'OFF'} ·{' '}
              {unlimitedDaily ? 'Back-to-back: Unlimited' : `Daily limit: ${dailyLimit}/day`}
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer shrink-0">
            <input
              type="checkbox"
              checked={autoStartEnabled}
              onChange={(e) => setAutoStartEnabled(e.target.checked)}
              className="rounded border-white/20 bg-[#0B0D10] text-blue-600 focus:ring-blue-500"
            />
            <span>Auto-run full Shorts pipeline after upload</span>
          </label>
        </div>

        {effectiveAutoProcess && autoPublishOn && !hasConnectedYouTube && (
          <p className="text-xs text-amber-300">
            No YouTube channel connected yet — clips will auto-render, and you can connect your channel in{' '}
            <Link to="/youtube" className="underline text-amber-200 hover:text-white">
              YouTube Manager
            </Link>{' '}
            for automatic publishing.
          </p>
        )}

        {effectiveAutoProcess && autoPublishOn && !unlimitedDaily && dailyLimit < maxClipsPerVideo && (
          <p className="text-xs text-amber-300">
            Your Daily Limit ({dailyLimit}/day) is lower than Max Clips / Video ({maxClipsPerVideo}), so extra clips will be queued for tomorrow. Turn on Back-to-Back Unlimited in{' '}
            <Link to="/settings" className="underline text-amber-200 hover:text-white">
              Settings
            </Link>{' '}
            to publish all clips immediately.
          </p>
        )}
      </div>

      {/* Drag and Drop Area */}
      <div
        onDragEnter={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          setDragActive(false);
        }}
        onDrop={handleDrop}
        className={`border border-dashed rounded-lg p-10 text-center transition-colors ${
          dragActive
            ? 'border-blue-500 bg-blue-500/[0.06]'
            : 'border-white/15 bg-[#12151B] hover:border-white/25'
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".mp4,.mov,.mkv,.webm,.m4v,video/*"
          onChange={(e) => validateAndSelect(e.target.files?.[0])}
          className="hidden"
          id="video-file-input"
        />

        <div className="space-y-4">
          <div className="w-12 h-12 rounded-lg bg-white/[0.05] border border-white/[0.08] flex items-center justify-center mx-auto">
            <Upload className="w-5 h-5 text-blue-400" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-medium text-white">
              Drag and drop your long-form video here
            </p>
            <p className="text-xs text-slate-400">
              Supports MP4, MOV, MKV, WEBM, M4V up to{' '}
              <span className="font-mono-tabular text-slate-300">{maxUploadMb} MB</span>
            </p>
          </div>
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-4 py-2 text-xs font-medium bg-white/[0.07] hover:bg-white/[0.12] text-white border border-white/10 rounded-md transition-colors"
            >
              Browse Local Files
            </button>
          </div>
        </div>
      </div>

      {validationError && (
        <div className="p-4 rounded-lg bg-red-950/40 border border-red-500/30 flex items-start gap-3">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <p className="text-xs text-red-200 leading-relaxed">{validationError}</p>
        </div>
      )}

      {/* Selected File Confirmation */}
      {selectedFile && (
        <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <FileVideo className="w-5 h-5 text-blue-400 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-white truncate">{selectedFile.name}</p>
              <p className="text-xs text-slate-400 font-mono-tabular mt-0.5">
                {formatBytes(selectedFile.size)} · {selectedFile.type || 'video/mp4'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setSelectedFile(null);
                if (fileInputRef.current) fileInputRef.current.value = '';
              }}
              className="px-3.5 py-2 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] rounded-md transition-colors"
            >
              Clear
            </button>
            <button
              type="button"
              disabled={startingUpload}
              onClick={() => void handleStartUpload()}
              className="px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors"
            >
              {startingUpload
                ? 'Starting...'
                : effectiveAutoProcess
                  ? 'Upload & Start Auto-Pipeline'
                  : 'Upload Video'}
            </button>
          </div>
        </div>
      )}

      {/* Active & Recent Upload Transfers */}
      {activeUploads.length > 0 && (
        <section className="bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-4">
            <h3 className="text-sm font-semibold text-white">Upload Queue</h3>
            <div className="flex items-center gap-4">
              <Link to="/processing" className="text-xs text-blue-400 hover:text-blue-300 font-medium">
                Live Pipeline Status
              </Link>
              <Link to="/library" className="text-xs text-slate-300 hover:text-white font-medium">
                Video Library
              </Link>
            </div>
          </div>
          <div className="divide-y divide-white/[0.06]">
            {activeUploads.map((item) => {
              const autoJob = autoPipelineJobs.find((j) => j.sourceVideoId === item.videoId);
              return (
                <div key={item.videoId} className="p-5 space-y-3">
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white truncate">{item.filename}</p>
                      <p className="text-xs text-slate-400 font-mono-tabular mt-0.5">
                        {formatBytes(item.uploadedBytes)} / {formatBytes(item.fileSize)} ·{' '}
                        {item.phase === 'uploading' && 'Uploading to server'}
                        {item.phase === 'inspecting' && 'Extracting metadata & preview frame'}
                        {item.phase === 'ready' &&
                          (autoJob
                            ? `Server Pipeline: ${autoJob.stage} (${autoJob.progress}%)`
                            : 'Ready in Video Library')}
                        {item.phase === 'cancelled' && 'Cancelled'}
                        {item.phase === 'failed' && 'Failed'}
                      </p>
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      {item.phase === 'uploading' && (
                        <button
                          type="button"
                          onClick={() => cancelVideoUpload(item.videoId)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-400 hover:text-red-300 bg-red-500/10 border border-red-500/20 rounded-md transition-colors"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          <span>Cancel Upload</span>
                        </button>
                      )}
                      {item.phase === 'inspecting' && (
                        <span className="inline-flex items-center gap-1.5 text-xs text-blue-400">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Inspecting</span>
                        </span>
                      )}
                      {item.phase === 'ready' && (
                        <Link
                          to="/processing"
                          className="inline-flex items-center gap-1.5 text-xs text-emerald-400 hover:text-emerald-300"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>{autoJob ? 'Track Live Pipeline' : 'Complete'}</span>
                        </Link>
                      )}
                      {(item.phase === 'ready' || item.phase === 'failed' || item.phase === 'cancelled') && (
                        <button
                          type="button"
                          onClick={() => dismissUploadItem(item.videoId)}
                          className="text-xs text-slate-400 hover:text-white"
                        >
                          Dismiss
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="w-full h-1.5 bg-white/[0.07] rounded-full overflow-hidden">
                    <div
                      className={`h-full transition-all duration-150 ${
                        item.phase === 'failed' || item.phase === 'cancelled'
                          ? 'bg-red-500'
                          : item.phase === 'ready'
                            ? 'bg-emerald-500'
                            : 'bg-blue-500'
                      }`}
                      style={{ width: `${item.progress}%` }}
                    />
                  </div>

                  {item.errorMessage && (
                    <p className="text-xs text-red-400">{item.errorMessage}</p>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
