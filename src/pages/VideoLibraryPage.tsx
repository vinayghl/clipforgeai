import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Film, Play, RefreshCw, Rocket, Scissors, Search, Sparkles, Trash2, Upload } from 'lucide-react';
import { useStudioData } from '../hooks/useStudioData';
import type { SourceVideo } from '../types/studio';
import { VideoPreviewModal } from '../components/VideoPreviewModal';
import {
  formatBytes,
  formatDisplayError,
  formatDuration,
  formatTimestamp,
  getStatusTone,
} from '../utils/formatters';

const PAGE_SIZE = 12;

export function VideoLibraryPage() {
  const {
    sourceVideos,
    processingJobs,
    autoPipelineJobs,
    mediaTokens,
    serverHealth,
    automationSettings,
    ensureBatchMediaTokens,
    retryVideoInspection,
    startHighlightGeneration,
    triggerAutoPipelineForVideo,
    deleteVideoAndArtifacts,
    settings,
    dataLoading,
  } = useStudioData();
  const navigate = useNavigate();

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'ready' | 'processing' | 'completed' | 'failed'
  >('all');
  const [page, setPage] = useState(1);
  const [previewVideo, setPreviewVideo] = useState<SourceVideo | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const tz = settings?.timezone || 'Asia/Kolkata';

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sourceVideos.filter((v) => {
      const matchesSearch = !q || v.originalName.toLowerCase().includes(q);
      const matchesStatus = statusFilter === 'all' || v.status === statusFilter;
      return matchesSearch && matchesStatus;
    });
  }, [sourceVideos, searchQuery, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(
    () => filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filtered, safePage]
  );

  const pageThumbIdsKey = useMemo(
    () =>
      pageItems
        .filter((v) => Boolean(v.thumbnailPath))
        .map((v) => v.id)
        .join(','),
    [pageItems]
  );

  // Ensure signed media tokens exist for thumbnails on the current page in one batched request
  useEffect(() => {
    if (!pageThumbIdsKey) return;
    const videoIds = pageThumbIdsKey.split(',').filter(Boolean);
    void ensureBatchMediaTokens({ videoIds });
  }, [pageThumbIdsKey, ensureBatchMediaTokens]);

  const handleRetry = async (video: SourceVideo) => {
    setBusyId(video.id);
    setActionError(null);
    try {
      await retryVideoInspection(video);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Retry failed.');
    } finally {
      setBusyId(null);
    }
  };

  const handleGenerateHighlights = async (video: SourceVideo, regenerate: boolean) => {
    setBusyId(video.id);
    setActionError(null);
    try {
      await startHighlightGeneration(video, regenerate);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to start highlight detection.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRunAutoPipeline = async (video: SourceVideo) => {
    setBusyId(video.id);
    setActionError(null);
    try {
      await triggerAutoPipelineForVideo(video);
      navigate('/processing');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to launch autonomous pipeline.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (video: SourceVideo) => {
    setBusyId(video.id);
    setActionError(null);
    try {
      await deleteVideoAndArtifacts(video);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
            Video Library
          </h2>
          <p className="text-sm text-slate-400">
            Source recordings stored on the backend server. Split consecutively every 60s or extract AI highlights from any ready video.
          </p>
        </div>
        <Link
          to="/upload"
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          <Upload className="w-3.5 h-3.5" />
          <span>Upload Video</span>
        </Link>
      </div>

      {/* Search and Status Filter Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setPage(1);
            }}
            placeholder="Search uploaded videos..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-[#12151B] border border-white/[0.08] rounded-md text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
          />
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#12151B] border border-white/[0.08] rounded-md self-start overflow-x-auto max-w-full">
          {(['all', 'ready', 'processing', 'completed', 'failed'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => {
                setStatusFilter(tab);
                setPage(1);
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                statusFilter === tab
                  ? 'bg-white/10 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab === 'all' ? 'All' : tab.charAt(0).toUpperCase() + tab.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {actionError && (
        <div className="p-3.5 rounded-md bg-red-950/40 border border-red-500/30 text-xs text-red-300">
          {actionError}
        </div>
      )}

      {/* Library Grid / Empty / Loading */}
      {dataLoading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {[1, 2, 3].map((n) => (
            <div
              key={n}
              className="h-64 bg-[#12151B] border border-white/[0.08] rounded-lg animate-pulse"
            />
          ))}
        </div>
      ) : pageItems.length === 0 ? (
        <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-12 text-center space-y-3">
          <Film className="w-9 h-9 text-slate-500 mx-auto" />
          <div className="space-y-1">
            <p className="text-sm font-medium text-white">
              {sourceVideos.length === 0 ? 'Your video library is empty' : 'No matching videos found'}
            </p>
            <p className="text-xs text-slate-400">
              {sourceVideos.length === 0
                ? 'Upload a video to store it on the server and extract AI highlight clips.'
                : 'Adjust your search query or status filter.'}
            </p>
          </div>
          {sourceVideos.length === 0 && (
            <Link
              to="/upload"
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload First Video</span>
            </Link>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {pageItems.map((video) => {
            const tone = getStatusTone(video.status);
            const token = mediaTokens[video.id];
            const thumbUrl =
              video.thumbnailPath && token
                ? `/api/videos/${encodeURIComponent(video.id)}/thumbnail?token=${encodeURIComponent(token)}`
                : '';

            const activeJob = processingJobs.find(
              (j) =>
                j.sourceVideoId === video.id &&
                (j.status === 'running' || j.status === 'queued')
            );
            const activeAutoJob = autoPipelineJobs.find(
              (j) =>
                j.sourceVideoId === video.id &&
                (j.status === 'running' || j.status === 'queued')
            );

            const needsGemini = automationSettings?.splitMode === 'ai_highlights';
            const canGenerate =
              (video.status === 'ready' || video.status === 'completed') &&
              !activeAutoJob &&
              busyId !== video.id &&
              (!needsGemini || serverHealth?.geminiConfigured !== false);

            return (
              <article
                key={video.id}
                className="bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden flex flex-col"
              >
                <div className="relative aspect-video bg-[#080A0D] border-b border-white/[0.06] overflow-hidden">
                  {thumbUrl ? (
                    <img
                      src={thumbUrl}
                      alt={video.originalName}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-slate-600">
                      <Film className="w-8 h-8" />
                    </div>
                  )}
                  <div className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/80 via-black/35 to-transparent pointer-events-none" />
                  <span className="absolute bottom-2.5 right-2.5 text-xs font-mono-tabular text-white bg-black/75 px-2 py-0.5 rounded">
                    {formatDuration(video.duration)}
                  </span>
                </div>

                <div className="p-4 flex-1 flex flex-col justify-between gap-4">
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-white truncate" title={video.originalName}>
                      {video.originalName}
                    </h3>
                    <p className="text-xs text-slate-400 flex items-center gap-2 flex-wrap">
                      <span className={tone.textClass}>{tone.label}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">{formatBytes(video.fileSize)}</span>
                      {video.width && video.height ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-tabular">
                            {video.width}×{video.height}
                          </span>
                        </>
                      ) : null}
                      {video.codec ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-tabular">{video.codec}</span>
                        </>
                      ) : null}
                    </p>

                    <p className="text-[11px] text-slate-500 flex items-center gap-2 flex-wrap">
                      <span>Uploaded {formatTimestamp(video.createdAt, tz)}</span>
                      <span aria-hidden="true">·</span>
                      {video.totalClips > 0 ? (
                        <Link to="/clips" className="text-blue-400 hover:text-blue-300 font-mono-tabular">
                          {video.totalClips} clips generated
                        </Link>
                      ) : (
                        <span className="font-mono-tabular">{video.totalClips} clips</span>
                      )}
                    </p>

                    {(video.status === 'processing' || activeAutoJob) && (activeJob || activeAutoJob) && (
                      <div className="space-y-1 pt-1">
                        <div className="flex items-center justify-between text-[11px] text-blue-300">
                          <span className="capitalize">
                            {activeAutoJob
                              ? activeAutoJob.stage
                              : activeJob?.stage.replace('_', ' ')}
                          </span>
                          <span className="font-mono-tabular">
                            {activeAutoJob ? activeAutoJob.progress : activeJob?.progress}%
                          </span>
                        </div>
                        <div className="h-1.5 bg-white/[0.06] rounded-full overflow-hidden">
                          <div
                            className="h-full bg-blue-500 transition-all duration-300"
                            style={{
                              width: `${Math.max(8, activeAutoJob ? activeAutoJob.progress : (activeJob?.progress ?? 8))}%`,
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {video.errorMessage && video.status !== 'processing' && video.status !== 'completed' && !activeAutoJob && (
                      <p className="text-xs text-red-400 line-clamp-3">
                        {formatDisplayError(video.errorMessage)}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-3 border-t border-white/[0.06] flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        onClick={() => setPreviewVideo(video)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] rounded-md transition-colors"
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>Preview</span>
                      </button>

                      {(video.status === 'ready' || video.status === 'completed') && !activeAutoJob && (
                        <>
                          <button
                            type="button"
                            disabled={!canGenerate}
                            onClick={() => void handleRunAutoPipeline(video)}
                            title="Run 11-stage autonomous Shorts pipeline and publish directly to YouTube"
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-500 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap"
                          >
                            <Rocket className="w-3.5 h-3.5" />
                            <span>Auto-Publish</span>
                          </button>

                          <button
                            type="button"
                            disabled={!canGenerate}
                            onClick={() =>
                              void handleGenerateHighlights(video, video.status === 'completed')
                            }
                            title={
                              serverHealth?.geminiConfigured === false
                                ? 'GEMINI_API_KEY secret is required on backend'
                                : undefined
                            }
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] disabled:opacity-50 rounded-md transition-colors whitespace-nowrap"
                          >
                            {video.status === 'completed' ? (
                              <>
                                <RefreshCw className="w-3.5 h-3.5" />
                                <span>Regenerate</span>
                              </>
                            ) : (
                              <>
                                <Sparkles className="w-3.5 h-3.5" />
                                <span>Clips Only</span>
                              </>
                            )}
                          </button>
                        </>
                      )}

                      {(video.status === 'processing' || activeAutoJob) && (
                        <Link
                          to="/processing"
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-blue-400 hover:text-blue-300"
                        >
                          <Scissors className="w-3.5 h-3.5" />
                          <span>View Pipeline</span>
                        </Link>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      {video.status === 'failed' && (
                        <button
                          type="button"
                          disabled={busyId === video.id}
                          onClick={() => void handleRetry(video)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-400 hover:text-blue-300 disabled:opacity-50"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Retry</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busyId === video.id || video.status === 'processing'}
                        onClick={() => void handleDelete(video)}
                        aria-label={`Delete ${video.originalName}`}
                        className="p-1.5 text-slate-400 hover:text-red-400 disabled:opacity-40 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between pt-2">
          <p className="text-xs text-slate-400 font-mono-tabular">
            Page {safePage} of {totalPages} ({filtered.length} videos)
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="px-3 py-1.5 text-xs font-medium bg-[#12151B] border border-white/[0.08] rounded-md text-slate-200 disabled:opacity-40"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="px-3 py-1.5 text-xs font-medium bg-[#12151B] border border-white/[0.08] rounded-md text-slate-200 disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
      )}

      <VideoPreviewModal video={previewVideo} onClose={() => setPreviewVideo(null)} />
    </div>
  );
}
