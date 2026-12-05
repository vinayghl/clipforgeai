import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  BarChart3,
  ExternalLink,
  Eye,
  MessageSquare,
  RefreshCw,
  ThumbsUp,
  Users,
  Video,
  Youtube,
} from 'lucide-react';
import { useStudioData } from '../hooks/useStudioData';
import {
  fetchYouTubeLiveAnalytics,
  type YouTubeLiveAnalyticsResponse,
} from '../services/apiClient';
import { formatTimestamp } from '../utils/formatters';

export function AnalyticsPage() {
  const { schedules, publishingLogs, autoPipelineJobs, youtubeAccounts, settings } = useStudioData();
  const tz = settings?.timezone || 'Asia/Kolkata';

  const connectedChannel = useMemo(
    () => youtubeAccounts.find((a) => a.status === 'connected') || null,
    [youtubeAccounts]
  );

  const publishedVideoIds = useMemo(() => {
    const ids = new Set<string>();
    schedules.forEach((s) => {
      if (s.youtubeVideoId) ids.add(s.youtubeVideoId);
    });
    publishingLogs.forEach((l) => {
      if (l.youtubeVideoId) ids.add(l.youtubeVideoId);
    });
    autoPipelineJobs.forEach((job) => {
      job.clips.forEach((clip) => {
        if (clip.youtubeVideoId) ids.add(clip.youtubeVideoId);
      });
    });
    return Array.from(ids);
  }, [autoPipelineJobs, publishingLogs, schedules]);

  const [analytics, setAnalytics] = useState<YouTubeLiveAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAnalytics = useCallback(async () => {
    if (!connectedChannel) {
      setAnalytics(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await fetchYouTubeLiveAnalytics(publishedVideoIds);
      setAnalytics(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sync YouTube Analytics.');
    } finally {
      setLoading(false);
    }
  }, [connectedChannel, publishedVideoIds]);

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

  const totalShortViews = useMemo(
    () => (analytics?.videos || []).reduce((acc, v) => acc + v.viewCount, 0),
    [analytics]
  );
  const totalShortLikes = useMemo(
    () => (analytics?.videos || []).reduce((acc, v) => acc + v.likeCount, 0),
    [analytics]
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-white tracking-tight">Analytics</h2>
          <p className="text-sm text-slate-400">
            Live channel and Shorts metrics retrieved directly from YouTube Data API v3.
          </p>
        </div>

        {connectedChannel && (
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadAnalytics()}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded-md transition-colors disabled:opacity-50 self-start"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{loading ? 'Syncing YouTube...' : 'Sync Live Metrics'}</span>
          </button>
        )}
      </div>

      {error && (
        <div className="p-3.5 rounded-md bg-red-950/40 border border-red-500/30 text-xs text-red-300">
          {error}
        </div>
      )}

      {!connectedChannel ? (
        <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-12 text-center space-y-3">
          <Youtube className="w-9 h-9 text-slate-500 mx-auto" />
          <p className="text-sm font-medium text-white">Connect your YouTube channel to view analytics</p>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            CLIPFORGE AI never shows simulated metrics. Connect your YouTube account via OAuth to load authentic view, subscriber, like, and comment counts.
          </p>
          <Link
            to="/youtube"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
          >
            <Youtube className="w-3.5 h-3.5" />
            <span>Connect YouTube Channel</span>
          </Link>
        </div>
      ) : (
        <>
          {/* Channel KPI Strip */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-5 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Channel Subscribers</span>
                <Users className="w-4 h-4 text-blue-400" />
              </div>
              <p className="text-2xl font-display font-semibold text-white font-mono-tabular">
                {(analytics?.channel?.subscriberCount ?? 0).toLocaleString()}
              </p>
              <p className="text-[11px] text-slate-500 truncate">
                {analytics?.channel?.channelTitle || connectedChannel.channelTitle}
              </p>
            </div>

            <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-5 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Total Channel Views</span>
                <Eye className="w-4 h-4 text-emerald-400" />
              </div>
              <p className="text-2xl font-display font-semibold text-white font-mono-tabular">
                {(analytics?.channel?.viewCount ?? 0).toLocaleString()}
              </p>
              <p className="text-[11px] text-slate-500">Lifetime channel views</p>
            </div>

            <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-5 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Channel Public Videos</span>
                <Video className="w-4 h-4 text-slate-400" />
              </div>
              <p className="text-2xl font-display font-semibold text-white font-mono-tabular">
                {(analytics?.channel?.videoCount ?? 0).toLocaleString()}
              </p>
              <p className="text-[11px] text-slate-500">
                {publishedVideoIds.length} published via CLIPFORGE AI
              </p>
            </div>

            <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-5 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Published Shorts Engagement</span>
                <ThumbsUp className="w-4 h-4 text-amber-400" />
              </div>
              <p className="text-2xl font-display font-semibold text-white font-mono-tabular">
                {totalShortViews.toLocaleString()}
              </p>
              <p className="text-[11px] text-slate-500 font-mono-tabular">
                {totalShortLikes.toLocaleString()} likes across {analytics?.videos.length ?? 0} Shorts
              </p>
            </div>
          </div>

          {/* Per-Short Breakdown */}
          {!analytics || analytics.videos.length === 0 ? (
            <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-12 text-center space-y-3">
              <BarChart3 className="w-8 h-8 text-slate-500 mx-auto" />
              <p className="text-sm font-medium text-white">No Shorts published from CLIPFORGE AI yet</p>
              <p className="text-xs text-slate-400 max-w-md mx-auto">
                Publish a vertical clip from the Clip Editor or Publishing Scheduler to track per-Short views, likes, and comments here.
              </p>
              <div className="flex items-center justify-center gap-3 pt-1">
                <Link
                  to="/editor"
                  className="px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
                >
                  Open Clip Editor
                </Link>
                <Link
                  to="/scheduler"
                  className="px-4 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded-md transition-colors"
                >
                  Open Scheduler
                </Link>
              </div>
            </div>
          ) : (
            <div className="bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-white/[0.07] flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white">Published Shorts Performance</h3>
                <span className="text-[11px] text-slate-500 font-mono-tabular">
                  Synced {formatTimestamp(analytics.syncedAt || analytics.fetchedAt, tz)}
                </span>
              </div>

              <div className="divide-y divide-white/[0.07]">
                {analytics.videos.map((v) => (
                  <div
                    key={v.youtubeVideoId}
                    className="px-5 py-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
                  >
                    <div className="flex items-center gap-3.5 min-w-0">
                      {v.thumbnailUrl && (
                        <img
                          src={v.thumbnailUrl}
                          alt={v.title}
                          referrerPolicy="no-referrer"
                          className="w-16 h-10 object-cover rounded border border-white/[0.08] shrink-0 bg-black"
                        />
                      )}
                      <div className="min-w-0">
                        <a
                          href={`https://www.youtube.com/shorts/${encodeURIComponent(v.youtubeVideoId)}`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sm font-medium text-white hover:text-blue-400 inline-flex items-center gap-1.5 truncate max-w-full"
                        >
                          <span className="truncate">{v.title}</span>
                          <ExternalLink className="w-3 h-3 shrink-0" />
                        </a>
                        <p className="text-xs text-slate-400">
                          Privacy: <span className="text-slate-300 capitalize">{v.privacyStatus}</span> ·{' '}
                          Published {formatTimestamp(v.publishedAt, tz)}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-6 text-xs font-mono-tabular shrink-0">
                      <div className="flex items-center gap-1.5 text-slate-200">
                        <Eye className="w-3.5 h-3.5 text-slate-400" />
                        <span>{v.viewCount.toLocaleString()}</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-slate-200">
                        <ThumbsUp className="w-3.5 h-3.5 text-slate-400" />
                        <span>{v.likeCount.toLocaleString()}</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-slate-200">
                        <MessageSquare className="w-3.5 h-3.5 text-slate-400" />
                        <span>{v.commentCount.toLocaleString()}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
