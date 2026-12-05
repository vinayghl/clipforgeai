import { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import {
  AUTO_PIPELINE_STAGES,
  type AutoPipelineClipItem,
  type AutoPipelineJob,
  type AutoPipelineStage,
} from '../types/studio';
import { formatDisplayError, formatDuration, formatTimestamp } from '../utils/formatters';

interface AutoPipelineBoardProps {
  jobs: AutoPipelineJob[];
  timeZone?: string;
  onRetryJob: (jobId: string) => Promise<unknown>;
  compact?: boolean;
  showLogs?: boolean;
}

function stageIndex(stage: AutoPipelineStage): number {
  const idx = AUTO_PIPELINE_STAGES.indexOf(stage);
  return idx >= 0 ? idx : 0;
}

function clipStatusDisplay(clip: AutoPipelineClipItem): { label: string; textClass: string } {
  switch (clip.status) {
    case 'published':
      return { label: 'Published', textClass: 'text-emerald-400' };
    case 'waiting_schedule':
      return { label: 'Queued in Scheduler', textClass: 'text-blue-400' };
    case 'rendered_only':
      return { label: 'Rendered (Auto-Publish Off)', textClass: 'text-slate-300' };
    case 'processing':
      return { label: 'Processing', textClass: 'text-blue-400' };
    case 'failed':
      return { label: 'Failed', textClass: 'text-red-400' };
    default:
      return { label: 'Queued', textClass: 'text-slate-400' };
  }
}

export function AutoPipelineBoard({
  jobs,
  timeZone = 'Asia/Kolkata',
  onRetryJob,
  compact = false,
  showLogs = false,
}: AutoPipelineBoardProps) {
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryErr, setRetryErr] = useState<string | null>(null);

  const visibleJobs = compact ? jobs.slice(0, 2) : jobs;

  const handleRetry = async (jobId: string) => {
    setRetryingId(jobId);
    setRetryErr(null);
    try {
      await onRetryJob(jobId);
    } catch (err) {
      setRetryErr(err instanceof Error ? err.message : 'Unable to retry automation job.');
    } finally {
      setRetryingId(null);
    }
  };

  if (visibleJobs.length === 0) {
    return null;
  }

  return (
    <div className="space-y-5">
      {retryErr && (
        <div className="p-3.5 rounded-md bg-red-950/40 border border-red-500/30 text-xs text-red-300">
          {retryErr}
        </div>
      )}

      {visibleJobs.map((job) => {
        const activeIdx = stageIndex(job.stage);
        const canRetry = job.status === 'failed' || job.status === 'partial';

        return (
          <article
            key={job.jobId}
            className="bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden divide-y divide-white/[0.06]"
          >
            {/* Header + KPI Strip */}
            <div className="p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2.5 flex-wrap">
                  {(job.status === 'running' || job.status === 'queued') && (
                    <Loader2 className="w-4 h-4 text-blue-400 animate-spin shrink-0" />
                  )}
                  {job.status === 'completed' && (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  )}
                  {(job.status === 'failed' || job.status === 'partial') && (
                    <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
                  )}
                  <h3 className="text-sm font-semibold text-white truncate">
                    {job.sourceVideoName}
                  </h3>
                  <span className="text-xs font-mono-tabular text-slate-400">
                    {job.durationSeconds > 0 ? formatDuration(job.durationSeconds) : 'Analyzing'}
                    {job.width && job.height ? ` · ${job.width}×${job.height}` : ''}
                  </span>
                </div>
                <p className="text-xs text-slate-400 flex items-center gap-2 flex-wrap">
                  <span className="text-blue-400 font-medium">{job.stage}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">{job.progress}%</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">
                    {job.splitMode === 'ai_highlights' ? 'Highlights' : 'Clips'}: {job.detectedHighlightsCount}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">
                    Generated: {job.clipsGeneratedCount}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular text-emerald-400">
                    Published: {job.clipsPublishedCount}
                  </span>
                  {job.retryCount > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular text-amber-400">
                        Retries: {job.retryCount}
                      </span>
                    </>
                  )}
                </p>
              </div>

              <div className="flex items-center gap-3 shrink-0">
                <span className="text-[11px] font-mono-tabular text-slate-500">
                  {formatTimestamp(job.updatedAt, timeZone)}
                </span>
                {canRetry && (
                  <button
                    type="button"
                    disabled={retryingId === job.jobId}
                    onClick={() => void handleRetry(job.jobId)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${retryingId === job.jobId ? 'animate-spin' : ''}`} />
                    <span>Retry Pending Clips</span>
                  </button>
                )}
              </div>
            </div>

            {/* 11-Stage Pipeline Stepper */}
            <div className="px-5 py-4 bg-[#0E1116]">
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-11 gap-2">
                {AUTO_PIPELINE_STAGES.map((stageName, idx) => {
                  const isCompleted =
                    job.status === 'completed'
                      ? true
                      : idx < activeIdx || (stageName === 'PUBLISHED' && job.stage === 'PUBLISHED' && job.clipsPublishedCount > 0);
                  const isActive =
                    job.status !== 'completed' &&
                    job.status !== 'failed' &&
                    idx === activeIdx;
                  const isFailed = job.status === 'failed' && idx === activeIdx;

                  return (
                    <div
                      key={stageName}
                      className={`px-2 py-2 rounded border text-[10px] leading-tight transition-colors ${
                        isFailed
                          ? 'bg-red-950/35 border-red-500/40 text-red-300'
                          : isActive
                            ? 'bg-blue-600/15 border-blue-500/45 text-blue-300'
                            : isCompleted
                              ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                              : 'bg-white/[0.02] border-white/[0.06] text-slate-500'
                      }`}
                    >
                      <div className="font-mono-tabular text-[9px] opacity-75 mb-0.5">
                        {String(idx + 1).padStart(2, '0')}
                      </div>
                      <div className="font-medium break-words">{stageName}</div>
                    </div>
                  );
                })}
              </div>

              {job.errorMessage && (
                <p className="mt-3 text-xs text-red-400">
                  {formatDisplayError(job.errorMessage)}
                </p>
              )}
            </div>

            {/* Per-Clip Independent Processing & Publishing Rows */}
            {job.clips.length > 0 && (
              <div className="overflow-x-auto max-h-[480px] overflow-y-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/[0.06] text-[11px] font-medium text-slate-400">
                      <th className="py-2.5 px-5">Clip</th>
                      <th className="py-2.5 px-3">Window</th>
                      <th className="py-2.5 px-3">Stage</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-3 text-right">Progress</th>
                      <th className="py-2.5 px-3 text-right">Retries</th>
                      <th className="py-2.5 px-5 text-right">YouTube</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05] text-xs">
                    {job.clips.map((clip) => {
                      const tone = clipStatusDisplay(clip);
                      return (
                        <tr key={clip.clipId} className="hover:bg-white/[0.02]">
                          <td className="py-3 px-5 max-w-xs">
                            <p className="font-medium text-white truncate">
                              #{clip.index} {clip.title}
                            </p>
                            {clip.errorMessage && (
                              <p className="text-[11px] text-red-400 mt-0.5 line-clamp-2">
                                {formatDisplayError(clip.errorMessage)}
                              </p>
                            )}
                            {clip.scheduledFor && clip.status === 'waiting_schedule' && (
                              <p className="text-[11px] text-slate-400 mt-0.5 font-mono-tabular">
                                Scheduled: {formatTimestamp(clip.scheduledFor, timeZone)}
                              </p>
                            )}
                          </td>
                          <td className="py-3 px-3 font-mono-tabular text-slate-400 whitespace-nowrap">
                            {formatDuration(clip.startTime)}–{formatDuration(clip.endTime)} ·{' '}
                            <span className="text-slate-300">{clip.highlightScore}</span>
                          </td>
                          <td className="py-3 px-3 text-slate-300 whitespace-nowrap">
                            {clip.stage}
                          </td>
                          <td className={`py-3 px-3 font-medium whitespace-nowrap ${tone.textClass}`}>
                            {tone.label}
                          </td>
                          <td className="py-3 px-3 text-right font-mono-tabular text-slate-200 whitespace-nowrap">
                            {clip.progress}%
                          </td>
                          <td className="py-3 px-3 text-right font-mono-tabular text-slate-400">
                            {clip.retryCount}
                          </td>
                          <td className="py-3 px-5 text-right whitespace-nowrap">
                            {clip.watchUrl ? (
                              <a
                                href={clip.watchUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300 font-medium"
                              >
                                <span>Watch Short</span>
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            ) : clip.status === 'waiting_schedule' ? (
                              <span className="inline-flex items-center gap-1 text-blue-400">
                                <Clock className="w-3 h-3" />
                                <span>Queued</span>
                              </span>
                            ) : (
                              <span className="text-slate-500">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Optional Server Execution Logs */}
            {showLogs && job.logs.length > 0 && (
              <div className="px-5 py-3.5 bg-[#0B0D10] space-y-1.5 max-h-48 overflow-y-auto">
                <p className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                  Backend Worker Execution Log
                </p>
                {job.logs.slice(0, 12).map((entry, idx) => (
                  <p
                    key={`${job.jobId}_log_${idx}`}
                    className={`text-[11px] leading-relaxed ${
                      entry.level === 'error'
                        ? 'text-red-400'
                        : entry.level === 'warning'
                          ? 'text-amber-300'
                          : entry.level === 'success'
                            ? 'text-emerald-400'
                            : 'text-slate-400'
                    }`}
                  >
                    <span className="font-mono-tabular text-slate-500 mr-2">
                      [{new Date(entry.at).toLocaleTimeString()}]
                    </span>
                    <span className="font-medium mr-1.5">{entry.stage}:</span>
                    <span>{entry.message}</span>
                  </p>
                ))}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
