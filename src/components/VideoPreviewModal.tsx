import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, Scissors, Sparkles, Trash2, X } from 'lucide-react';
import { useStudioData } from '../hooks/useStudioData';
import type { SourceVideo } from '../types/studio';
import { formatBytes, formatDuration, formatTimestamp, getStatusTone } from '../utils/formatters';

interface VideoPreviewModalProps {
  video: SourceVideo | null;
  onClose: () => void;
}

export function VideoPreviewModal({ video, onClose }: VideoPreviewModalProps) {
  const {
    sourceVideos,
    mediaTokens,
    ensureMediaToken,
    retryVideoInspection,
    startHighlightGeneration,
    deleteVideoAndArtifacts,
    settings,
  } = useStudioData();
  const [token, setToken] = useState<string>('');
  const [loadingToken, setLoadingToken] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const liveVideo = video ? sourceVideos.find((v) => v.id === video.id) || video : null;

  const liveVideoId = liveVideo?.id || '';

  useEffect(() => {
    if (!liveVideoId) {
      setToken('');
      setActionError(null);
      return;
    }
    const cached = mediaTokens[liveVideoId];
    if (cached) {
      setToken(cached);
      return;
    }
    setLoadingToken(true);
    ensureMediaToken(liveVideoId)
      .then((t) => setToken(t))
      .catch((err) => setActionError(err instanceof Error ? err.message : 'Failed to load video stream.'))
      .finally(() => setLoadingToken(false));
  }, [liveVideoId, mediaTokens, ensureMediaToken]);

  if (!liveVideo) return null;

  const tone = getStatusTone(liveVideo.status);
  const streamUrl = token
    ? `/api/videos/${encodeURIComponent(liveVideo.id)}/stream?token=${encodeURIComponent(token)}`
    : '';

  const handleRetry = async () => {
    setActionBusy(true);
    setActionError(null);
    try {
      await retryVideoInspection(liveVideo);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Retry failed.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleHighlights = async (regenerate: boolean) => {
    setActionBusy(true);
    setActionError(null);
    try {
      await startHighlightGeneration(liveVideo, regenerate);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to start AI highlight extraction.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleDelete = async () => {
    setActionBusy(true);
    setActionError(null);
    try {
      await deleteVideoAndArtifacts(liveVideo);
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Delete failed.');
      setActionBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="video-preview-title"
    >
      <div className="w-full max-w-4xl bg-[#12151B] border border-white/[0.1] rounded-lg overflow-hidden shadow-2xl">
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h2 id="video-preview-title" className="text-base font-semibold text-white truncate">
              {liveVideo.originalName}
            </h2>
            <p className="text-xs text-slate-400 mt-0.5 flex items-center gap-2 flex-wrap">
              <span className={tone.textClass}>{tone.label}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">{formatBytes(liveVideo.fileSize)}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">{formatDuration(liveVideo.duration)}</span>
              <span aria-hidden="true">·</span>
              <span>{formatTimestamp(liveVideo.createdAt, settings?.timezone)}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close preview"
            className="p-2 text-slate-400 hover:text-white rounded-md hover:bg-white/5 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="bg-black aspect-video w-full flex items-center justify-center">
          {loadingToken ? (
            <p className="text-xs text-slate-400">Authorizing media stream...</p>
          ) : streamUrl ? (
            <video
              key={streamUrl}
              src={streamUrl}
              controls
              preload="metadata"
              className="w-full h-full max-h-[60vh] object-contain"
            />
          ) : (
            <p className="text-xs text-slate-400">Video file unavailable for playback.</p>
          )}
        </div>

        <div className="p-5 space-y-4">
          {actionError && (
            <div className="p-3 rounded-md bg-red-950/40 border border-red-500/30 text-xs text-red-300">
              {actionError}
            </div>
          )}

          {liveVideo.errorMessage && (
            <div className="p-3 rounded-md bg-red-950/40 border border-red-500/30 text-xs text-red-300">
              {liveVideo.errorMessage}
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-3 border-y border-white/[0.07]">
            <div>
              <p className="text-xs text-slate-400">Resolution</p>
              <p className="text-sm font-medium text-white font-mono-tabular mt-0.5">
                {liveVideo.width && liveVideo.height
                  ? `${liveVideo.width} × ${liveVideo.height}`
                  : 'Pending'}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-400">Frame Rate</p>
              <p className="text-sm font-medium text-white font-mono-tabular mt-0.5">
                {liveVideo.fps ? `${liveVideo.fps} fps` : 'Pending'}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-400">Video Codec</p>
              <p className="text-sm font-medium text-white font-mono-tabular mt-0.5">
                {liveVideo.codec || 'Pending'}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-400">Generated Clips</p>
              <p className="text-sm font-medium text-white font-mono-tabular mt-0.5">
                {liveVideo.totalClips > 0 ? (
                  <Link
                    to="/clips"
                    onClick={onClose}
                    className="text-blue-400 hover:text-blue-300"
                  >
                    {liveVideo.totalClips} clips
                  </Link>
                ) : (
                  '0 clips'
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap">
            <p className="text-xs text-slate-500 font-mono-tabular truncate max-w-md">
              {liveVideo.filePath}
            </p>
            <div className="flex items-center gap-2.5">
              {(liveVideo.status === 'ready' || liveVideo.status === 'completed') && (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void handleHighlights(liveVideo.status === 'completed')}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors"
                >
                  {liveVideo.status === 'completed' ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Regenerate Highlights</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Generate AI Clips</span>
                    </>
                  )}
                </button>
              )}
              {liveVideo.status === 'processing' && (
                <Link
                  to="/processing"
                  onClick={onClose}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-blue-300 rounded-md transition-colors"
                >
                  <Scissors className="w-3.5 h-3.5" />
                  <span>Processing in Background</span>
                </Link>
              )}
              {liveVideo.status === 'failed' && (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void handleRetry()}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Inspection</span>
                </button>
              )}
              <button
                type="button"
                disabled={actionBusy || liveVideo.status === 'processing'}
                onClick={() => void handleDelete()}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-red-600/15 hover:bg-red-600/25 text-red-400 border border-red-500/25 disabled:opacity-40 rounded-md transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete Video</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
