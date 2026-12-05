import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Download,
  Film,
  Play,
  RefreshCw,
  Scissors,
  Search,
  Sliders,
  Trash2,
  Upload,
  X,
  Youtube,
} from 'lucide-react';
import { useStudioData } from '../hooks/useStudioData';
import type { ClipRecord } from '../types/studio';
import { formatDuration, formatTimestamp, getStatusTone } from '../utils/formatters';

const CLIPS_PAGE_SIZE = 24;

export function MyClipsPage() {
  const {
    clips,
    sourceVideos,
    schedules,
    publishingLogs,
    mediaTokens,
    ensureClipMediaToken,
    ensureBatchMediaTokens,
    deleteClipAndArtifacts,
    startHighlightGeneration,
    settings,
    dataLoading,
  } = useStudioData();

  const publishedVideoByClip = new Map<string, string>();
  schedules.forEach((s) => {
    if (s.youtubeVideoId) publishedVideoByClip.set(s.clipId, s.youtubeVideoId);
  });
  publishingLogs.forEach((l) => {
    if (l.clipId && l.youtubeVideoId && !publishedVideoByClip.has(l.clipId)) {
      publishedVideoByClip.set(l.clipId, l.youtubeVideoId);
    }
  });

  const tz = settings?.timezone || 'Asia/Kolkata';

  const [searchQuery, setSearchQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [page, setPage] = useState(1);
  const [previewClip, setPreviewClip] = useState<ClipRecord | null>(null);
  const [busyClipId, setBusyClipId] = useState<string | null>(null);
  const [regeneratingVideoId, setRegeneratingVideoId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const sourceMap = useMemo(() => new Map(sourceVideos.map((v) => [v.id, v])), [sourceVideos]);

  const filteredClips = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return clips.filter((clip) => {
      const matchesSource = sourceFilter === 'all' || clip.sourceVideoId === sourceFilter;
      const matchesSearch =
        !q ||
        clip.title.toLowerCase().includes(q) ||
        (clip.description || '').toLowerCase().includes(q) ||
        (clip.reason || '').toLowerCase().includes(q);
      return matchesSource && matchesSearch;
    });
  }, [clips, sourceFilter, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredClips.length / CLIPS_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visibleClips = useMemo(
    () => filteredClips.slice((safePage - 1) * CLIPS_PAGE_SIZE, safePage * CLIPS_PAGE_SIZE),
    [filteredClips, safePage]
  );

  const visibleThumbClipIdsKey = useMemo(
    () =>
      visibleClips
        .filter((clip) => Boolean(clip.thumbnailPath))
        .map((clip) => clip.id)
        .join(','),
    [visibleClips]
  );

  useEffect(() => {
    if (!visibleThumbClipIdsKey) return;
    const clipIds = visibleThumbClipIdsKey.split(',').filter(Boolean);
    void ensureBatchMediaTokens({ clipIds });
  }, [visibleThumbClipIdsKey, ensureBatchMediaTokens]);

  const previewClipId = previewClip?.id || '';
  useEffect(() => {
    if (previewClipId && !mediaTokens[previewClipId]) {
      void ensureClipMediaToken(previewClipId).catch(() => undefined);
    }
  }, [previewClipId, mediaTokens, ensureClipMediaToken]);

  const handleDownload = async (clip: ClipRecord) => {
    setActionError(null);
    try {
      const token = await ensureClipMediaToken(clip.id);
      const url = `/api/clips/${encodeURIComponent(clip.id)}/stream?token=${encodeURIComponent(token)}&download=1`;
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${clip.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60) || clip.id}.mp4`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to download clip.');
    }
  };

  const handleDelete = async (clip: ClipRecord) => {
    setBusyClipId(clip.id);
    setActionError(null);
    try {
      await deleteClipAndArtifacts(clip);
      if (previewClip?.id === clip.id) {
        setPreviewClip(null);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete clip.');
    } finally {
      setBusyClipId(null);
    }
  };

  const handleRegenerateSource = async (sourceVideoId: string) => {
    const parentVideo = sourceMap.get(sourceVideoId);
    if (!parentVideo) return;
    setRegeneratingVideoId(sourceVideoId);
    setActionError(null);
    try {
      await startHighlightGeneration(parentVideo, true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to regenerate highlights.');
    } finally {
      setRegeneratingVideoId(null);
    }
  };

  const previewToken = previewClip ? mediaTokens[previewClip.id] : '';
  const previewStreamUrl =
    previewClip && previewToken
      ? `/api/clips/${encodeURIComponent(previewClip.id)}/stream?token=${encodeURIComponent(previewToken)}`
      : '';

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-white tracking-tight">My Clips</h2>
          <p className="text-sm text-slate-400">
            AI-detected highlights extracted from your source recordings with timestamps, scores, and local MP4 playback.
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <Link
            to="/library"
            className="px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#12151B] hover:bg-[#191D26] border border-white/[0.08] rounded-md transition-colors whitespace-nowrap"
          >
            Video Library
          </Link>
          <Link
            to="/upload"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors whitespace-nowrap"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Upload Video</span>
          </Link>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search clip titles, summaries, or selection reasons..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-[#12151B] border border-white/[0.08] rounded-md text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
          />
        </div>

        <div className="flex items-center gap-2">
          <select
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
            aria-label="Filter clips by source video"
            className="px-3 py-2 text-xs bg-[#12151B] border border-white/[0.08] rounded-md text-slate-200 focus:outline-none focus:border-blue-500"
          >
            <option value="all">All Source Videos ({clips.length})</option>
            {sourceVideos.map((v) => (
              <option key={v.id} value={v.id}>
                {v.originalName}
              </option>
            ))}
          </select>

          {sourceFilter !== 'all' && sourceMap.get(sourceFilter) && (
            <button
              type="button"
              disabled={
                regeneratingVideoId === sourceFilter ||
                sourceMap.get(sourceFilter)?.status === 'processing'
              }
              onClick={() => void handleRegenerateSource(sourceFilter)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Regenerate Highlights</span>
            </button>
          )}
        </div>
      </div>

      {actionError && (
        <div className="p-3.5 rounded-md bg-red-950/40 border border-red-500/30 text-xs text-red-300">
          {actionError}
        </div>
      )}

      {dataLoading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {[1, 2, 3].map((n) => (
            <div
              key={n}
              className="h-72 bg-[#12151B] border border-white/[0.08] rounded-lg animate-pulse"
            />
          ))}
        </div>
      ) : filteredClips.length === 0 ? (
        <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-12 text-center space-y-3">
          <Scissors className="w-9 h-9 text-slate-500 mx-auto" />
          <div className="space-y-1">
            <p className="text-sm font-medium text-white">
              {clips.length === 0 ? 'No AI highlight clips generated yet' : 'No matching clips found'}
            </p>
            <p className="text-xs text-slate-400 max-w-md mx-auto">
              {clips.length === 0
                ? sourceVideos.length > 0
                  ? 'Open your Video Library and click "Generate AI Clips" on any ready recording.'
                  : 'Upload a long-form video first, then run AI highlight detection to extract clips.'
                : 'Adjust your search query or source video filter.'}
            </p>
          </div>
          {clips.length === 0 && (
            <Link
              to={sourceVideos.length > 0 ? '/library' : '/upload'}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
            >
              <Film className="w-3.5 h-3.5" />
              <span>{sourceVideos.length > 0 ? 'Go to Video Library' : 'Upload First Video'}</span>
            </Link>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {visibleClips.map((clip) => {
            const statusTone = getStatusTone(clip.status);
            const pubTone = getStatusTone(clip.publishingStatus);
            const parentVideo = sourceMap.get(clip.sourceVideoId);
            const token = mediaTokens[clip.id];
            const thumbUrl =
              clip.thumbnailPath && token
                ? `/api/clips/${encodeURIComponent(clip.id)}/thumbnail?token=${encodeURIComponent(token)}`
                : '';

            return (
              <article
                key={clip.id}
                className="bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden flex flex-col"
              >
                <div className="relative aspect-video bg-[#080A0D] border-b border-white/[0.06] overflow-hidden">
                  {thumbUrl ? (
                    <img
                      src={thumbUrl}
                      alt={clip.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-slate-600">
                      <Scissors className="w-8 h-8" />
                    </div>
                  )}
                  <div className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/80 via-black/35 to-transparent pointer-events-none" />
                  <span className="absolute bottom-2.5 left-2.5 text-[11px] font-mono-tabular text-blue-300 bg-black/75 px-2 py-0.5 rounded">
                    Score {clip.highlightScore}/100
                  </span>
                  <span className="absolute bottom-2.5 right-2.5 text-xs font-mono-tabular text-white bg-black/75 px-2 py-0.5 rounded">
                    {formatDuration(clip.duration)}
                  </span>
                </div>

                <div className="p-4 flex-1 flex flex-col justify-between gap-4">
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-white line-clamp-2" title={clip.title}>
                      {clip.title}
                    </h3>

                    <p className="text-xs text-slate-400 flex items-center gap-2 flex-wrap">
                      <span className={statusTone.textClass}>{statusTone.label}</span>
                      <span aria-hidden="true">·</span>
                      <span className={pubTone.textClass}>{pubTone.label}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">
                        {formatDuration(clip.startTime)}–{formatDuration(clip.endTime)}
                      </span>
                    </p>

                    {clip.description && (
                      <p className="text-xs text-slate-300 line-clamp-2 leading-relaxed">
                        {clip.description}
                      </p>
                    )}

                    {clip.reason && (
                      <p className="text-[11px] text-slate-400 line-clamp-2">
                        Why selected: <span className="text-slate-300">{clip.reason}</span>
                      </p>
                    )}

                    <p className="text-[11px] text-slate-500 truncate">
                      From {parentVideo?.originalName || clip.sourceVideoId} ·{' '}
                      {formatTimestamp(clip.createdAt, tz)}
                    </p>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-3 border-t border-white/[0.06]">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setPreviewClip(clip)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] rounded-md transition-colors"
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>Preview</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleDownload(clip)}
                        aria-label={`Download ${clip.title}`}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] rounded-md transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>MP4</span>
                      </button>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {publishedVideoByClip.get(clip.id) && (
                        <a
                          href={`https://www.youtube.com/shorts/${encodeURIComponent(publishedVideoByClip.get(clip.id) || '')}`}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={`Watch ${clip.title} on YouTube`}
                          className="p-1.5 text-emerald-400 hover:text-emerald-300 transition-colors"
                          title="Watch on YouTube"
                        >
                          <Youtube className="w-4 h-4" />
                        </a>
                      )}
                      <Link
                        to={`/editor/${encodeURIComponent(clip.id)}`}
                        aria-label={`Open ${clip.title} in Clip Editor`}
                        className="p-1.5 text-slate-400 hover:text-blue-400 transition-colors"
                        title="Open in Clip Editor & Publish"
                      >
                        <Sliders className="w-4 h-4" />
                      </Link>
                      <button
                        type="button"
                        disabled={busyClipId === clip.id}
                        onClick={() => void handleDelete(clip)}
                        aria-label={`Delete ${clip.title}`}
                        className="p-1.5 text-slate-400 hover:text-red-400 disabled:opacity-50 transition-colors"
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

      {totalPages > 1 && (
        <div className="flex items-center justify-between pt-2">
          <p className="text-xs text-slate-400 font-mono-tabular">
            Page {safePage} of {totalPages} ({filteredClips.length} clips)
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

      {/* Clip Stream Modal */}
      {previewClip && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="clip-preview-title"
        >
          <div className="w-full max-w-3xl bg-[#12151B] border border-white/[0.1] rounded-lg overflow-hidden shadow-2xl">
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-4">
              <div className="min-w-0">
                <h3 id="clip-preview-title" className="text-base font-semibold text-white truncate">
                  {previewClip.title}
                </h3>
                <p className="text-xs text-slate-400 mt-0.5 flex items-center gap-2 flex-wrap">
                  <span className="text-blue-400 font-mono-tabular">
                    Score {previewClip.highlightScore}/100
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">
                    {formatDuration(previewClip.startTime)} – {formatDuration(previewClip.endTime)} (
                    {formatDuration(previewClip.duration)})
                  </span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewClip(null)}
                aria-label="Close clip preview"
                className="p-2 text-slate-400 hover:text-white rounded-md hover:bg-white/5 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="bg-black aspect-video w-full flex items-center justify-center">
              {previewStreamUrl ? (
                <video
                  key={previewStreamUrl}
                  src={previewStreamUrl}
                  controls
                  autoPlay
                  preload="metadata"
                  className="w-full h-full max-h-[60vh] object-contain"
                />
              ) : (
                <p className="text-xs text-slate-400">Authorizing clip stream...</p>
              )}
            </div>

            <div className="p-5 space-y-4">
              {previewClip.description && (
                <p className="text-xs text-slate-300 leading-relaxed">{previewClip.description}</p>
              )}
              {previewClip.reason && (
                <p className="text-xs text-slate-400">
                  Selection reason: <span className="text-slate-200">{previewClip.reason}</span>
                </p>
              )}

              <div className="flex items-center justify-between gap-3 pt-2 border-t border-white/[0.07] flex-wrap">
                <Link
                  to={`/editor/${encodeURIComponent(previewClip.id)}`}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded-md transition-colors"
                >
                  <Sliders className="w-3.5 h-3.5" />
                  <span>Open in Clip Editor</span>
                </Link>

                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => void handleDownload(previewClip)}
                    className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download MP4</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyClipId === previewClip.id}
                    onClick={() => void handleDelete(previewClip)}
                    className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-red-600/15 hover:bg-red-600/25 border border-red-500/25 text-red-400 rounded-md transition-colors disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete Clip</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
