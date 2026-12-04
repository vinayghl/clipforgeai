import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  Film,
  Play,
  Scissors,
  Upload,
} from 'lucide-react';
import { AutoPipelineBoard } from '../components/AutoPipelineBoard';
import { useStudioData } from '../hooks/useStudioData';
import type { SourceVideo } from '../types/studio';
import { VideoPreviewModal } from '../components/VideoPreviewModal';
import { formatBytes, formatDuration, formatTimestamp, getStatusTone } from '../utils/formatters';

export function DashboardPage() {
  const {
    sourceVideos,
    clips,
    schedules,
    processingJobs,
    autoPipelineJobs,
    automationSettings,
    publishingLogs,
    youtubeAccounts,
    settings,
    dataLoading,
    retryAutoJob,
  } = useStudioData();
  const [previewVideo, setPreviewVideo] = useState<SourceVideo | null>(null);

  const tz = settings?.timezone || 'Asia/Kolkata';
  const connectedChannel = youtubeAccounts.find((acc) => acc.status === 'connected');

  const totalUploadedVideos = sourceVideos.length;
  const totalGeneratedClips = Math.max(
    clips.length,
    autoPipelineJobs.reduce((sum, j) => sum + j.clipsGeneratedCount, 0)
  );
  const publishedVideos = Math.max(
    clips.filter((c) => c.publishingStatus === 'published').length,
    autoPipelineJobs.reduce((sum, j) => sum + j.clipsPublishedCount, 0)
  );
  const scheduledClips =
    schedules.filter((s) => s.status === 'scheduled').length +
    autoPipelineJobs.reduce(
      (sum, j) => sum + j.clips.filter((c) => c.status === 'waiting_schedule').length,
      0
    );
  const processingVideos =
    autoPipelineJobs.filter((j) => j.status === 'running' || j.status === 'queued').length +
    processingJobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
  const failedJobs =
    autoPipelineJobs.filter((j) => j.status === 'failed').length +
    processingJobs.filter((j) => j.status === 'failed').length +
    sourceVideos.filter((v) => v.status === 'failed').length;

  const upcomingSchedules = schedules.filter((s) => s.status === 'scheduled').slice(0, 6);
  const recentVideos = sourceVideos.slice(0, 5);
  const recentActivity = publishingLogs.slice(0, 8);

  const kpis = [
    { label: 'Uploaded Videos', value: totalUploadedVideos, icon: Film, tone: 'text-white' },
    { label: 'Generated Clips', value: totalGeneratedClips, icon: Scissors, tone: 'text-white' },
    { label: 'Published Shorts', value: publishedVideos, icon: CheckCircle2, tone: 'text-emerald-400' },
    { label: 'Queued / Scheduled', value: scheduledClips, icon: CalendarClock, tone: 'text-blue-400' },
    { label: 'Active Pipelines', value: processingVideos, icon: Clock, tone: 'text-amber-400' },
    { label: 'Failed Jobs', value: failedJobs, icon: AlertTriangle, tone: failedJobs > 0 ? 'text-red-400' : 'text-slate-400' },
  ];

  return (
    <div className="space-y-8">
      {/* Studio Overview Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
            Creator Studio Overview
          </h2>
          <p className="text-sm text-slate-400">
            One video. Multiple clips. Zero repetitive work.{' '}
            <span className="text-slate-600" aria-hidden="true">·</span>{' '}
            <Link to="/youtube" className="hover:underline">
              {connectedChannel ? (
                <span className="text-emerald-400">YouTube: {connectedChannel.channelTitle}</span>
              ) : (
                <span className="text-slate-400 hover:text-white">Connect YouTube Channel</span>
              )}
            </Link>{' '}
            <span className="text-slate-600" aria-hidden="true">·</span>{' '}
            <Link to="/settings" className="hover:underline text-slate-400 hover:text-white">
              Auto-Publish: {automationSettings?.autoPublishEnabled !== false ? 'ON' : 'OFF'}
            </Link>
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <Link
            to="/library"
            className="px-4 py-2 text-xs font-medium text-slate-200 bg-[#12151B] hover:bg-[#191D26] border border-white/[0.08] rounded-md transition-colors whitespace-nowrap"
          >
            Open Video Library
          </Link>
          <Link
            to="/upload"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors whitespace-nowrap"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Quick Upload</span>
          </Link>
        </div>
      </div>

      {/* Live Firestore & Automation KPI Strip */}
      <section aria-label="Studio statistics">
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-px bg-white/[0.08] border border-white/[0.08] rounded-lg overflow-hidden">
          {kpis.map((kpi) => {
            const Icon = kpi.icon;
            return (
              <div key={kpi.label} className="bg-[#12151B] p-5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-400 truncate">{kpi.label}</span>
                  <Icon className="w-4 h-4 text-slate-500 shrink-0" />
                </div>
                <p className={`text-2xl font-semibold font-mono-tabular ${kpi.tone}`}>
                  {dataLoading ? '—' : kpi.value}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      {/* Live 11-Stage Autonomous Pipeline Tracker */}
      {autoPipelineJobs.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-white">Live Autonomous Pipeline</h3>
            <Link to="/processing" className="text-xs text-blue-400 hover:text-blue-300 font-medium">
              View Full Pipeline &amp; Logs
            </Link>
          </div>
          <AutoPipelineBoard
            jobs={autoPipelineJobs}
            timeZone={tz}
            onRetryJob={retryAutoJob}
            compact
          />
        </section>
      )}

      {/* Main Two-Column Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Recent Source Videos & Quick Upload */}
        <section className="lg:col-span-7 bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-4">
            <h3 className="text-sm font-semibold text-white">Recent Source Videos</h3>
            <Link to="/library" className="text-xs text-blue-400 hover:text-blue-300 font-medium">
              View all
            </Link>
          </div>

          {dataLoading ? (
            <div className="p-6 space-y-3">
              <div className="h-10 bg-white/[0.04] rounded animate-pulse" />
              <div className="h-10 bg-white/[0.04] rounded animate-pulse" />
              <div className="h-10 bg-white/[0.04] rounded animate-pulse" />
            </div>
          ) : recentVideos.length === 0 ? (
            <div className="p-10 text-center space-y-3">
              <Film className="w-8 h-8 text-slate-500 mx-auto" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-white">No source videos uploaded yet</p>
                <p className="text-xs text-slate-400 max-w-sm mx-auto">
                  Upload your first MP4 or MOV recording to inspect metadata and prepare it for clip extraction.
                </p>
              </div>
              <Link
                to="/upload"
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Upload First Video</span>
              </Link>
            </div>
          ) : (
            <div className="divide-y divide-white/[0.06]">
              {recentVideos.map((video) => {
                const tone = getStatusTone(video.status);
                return (
                  <div
                    key={video.id}
                    className="px-5 py-3.5 flex items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="text-sm font-medium text-white truncate">{video.originalName}</p>
                      <p className="text-xs text-slate-400 flex items-center gap-2 flex-wrap">
                        <span className={tone.textClass}>{tone.label}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-tabular">{formatDuration(video.duration)}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-tabular">{formatBytes(video.fileSize)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatTimestamp(video.createdAt, tz)}</span>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPreviewVideo(video)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] rounded-md transition-colors shrink-0"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>Preview</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Right: Upcoming Schedule + Recent Activity */}
        <div className="lg:col-span-5 space-y-6">
          <section className="bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-4">
              <h3 className="text-sm font-semibold text-white">Upcoming Publication Schedule</h3>
              <Link to="/scheduler" className="text-xs text-blue-400 hover:text-blue-300 font-medium">
                Configure
              </Link>
            </div>
            {upcomingSchedules.length === 0 ? (
              <div className="p-6 text-center space-y-2">
                <p className="text-xs text-slate-400">
                  No scheduled YouTube Shorts yet. Preferred timezone: <span className="text-slate-200 font-mono-tabular">{tz}</span>
                </p>
              </div>
            ) : (
              <div className="divide-y divide-white/[0.06]">
                {upcomingSchedules.map((item) => (
                  <div key={item.id} className="px-5 py-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-white truncate">Clip {item.clipId}</p>
                      <p className="text-xs text-slate-400 font-mono-tabular mt-0.5">
                        {formatTimestamp(item.scheduledFor, item.timezone || tz)}
                      </p>
                    </div>
                    <span className="text-xs font-medium text-blue-400 whitespace-nowrap">
                      Scheduled
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-4">
              <h3 className="text-sm font-semibold text-white">Recent Activity</h3>
              <span className="text-xs text-slate-500 font-mono-tabular">{tz}</span>
            </div>
            {recentActivity.length === 0 ? (
              <div className="p-6 text-center">
                <p className="text-xs text-slate-400">
                  Activity events will appear here as you upload videos and run jobs.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-white/[0.06]">
                {recentActivity.map((log) => {
                  const tone = getStatusTone(log.status);
                  return (
                    <div key={log.id} className="px-5 py-3 space-y-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className={`text-xs font-medium ${tone.textClass}`}>{log.action}</span>
                        <span className="text-[11px] text-slate-500 font-mono-tabular">
                          {formatTimestamp(log.createdAt, tz)}
                        </span>
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed">{log.message}</p>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      <VideoPreviewModal video={previewVideo} onClose={() => setPreviewVideo(null)} />
    </div>
  );
}
