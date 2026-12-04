import { useState } from 'react';
import { Cpu, RefreshCw } from 'lucide-react';
import { useStudioData } from '../hooks/useStudioData';
import type { ProcessingJob, SourceVideo } from '../types/studio';
import { formatDisplayError, formatTimestamp, getStatusTone } from '../utils/formatters';

const STAGE_LABELS: Record<ProcessingJob['stage'], string> = {
  upload_inspection: 'Upload Inspection',
  audio_extraction: 'Audio Extraction',
  transcription: 'Speech Transcription',
  highlight_detection: 'AI Highlight Detection',
  clip_rendering: 'Clip Rendering',
  youtube_upload: 'YouTube Upload',
};

export function ProcessingPage() {
  const {
    processingJobs,
    sourceVideos,
    transcriptsByJob,
    retryVideoInspection,
    startHighlightGeneration,
    settings,
    dataLoading,
  } = useStudioData();
  const [retryError, setRetryError] = useState<string | null>(null);
  const tz = settings?.timezone || 'Asia/Kolkata';

  const videoNameMap = new Map(sourceVideos.map((v) => [v.id, v.originalName]));

  const handleRetryJob = async (job: ProcessingJob, sourceVideo: SourceVideo) => {
    setRetryError(null);
    try {
      if (job.stage === 'upload_inspection') {
        await retryVideoInspection(sourceVideo);
      } else {
        await startHighlightGeneration(sourceVideo, sourceVideo.status === 'completed');
      }
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : 'Unable to retry job.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
          AI Processing Queue
        </h2>
        <p className="text-sm text-slate-400">
          Real-time background jobs persisted in Cloud Firestore across inspection, audio extraction, Gemini speech transcription, highlight detection, and clip rendering.
        </p>
      </div>

      {retryError && (
        <div className="p-3.5 rounded-md bg-red-950/40 border border-red-500/30 text-xs text-red-300">
          {retryError}
        </div>
      )}

      <section className="bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">Job History &amp; Active Tasks</h3>
          <span className="text-xs text-slate-400 font-mono-tabular">
            {processingJobs.length} total jobs
          </span>
        </div>

        {dataLoading ? (
          <div className="p-6 space-y-3">
            <div className="h-10 bg-white/[0.04] rounded animate-pulse" />
            <div className="h-10 bg-white/[0.04] rounded animate-pulse" />
          </div>
        ) : processingJobs.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <Cpu className="w-8 h-8 text-slate-500 mx-auto" />
            <p className="text-sm font-medium text-white">No processing jobs recorded yet</p>
            <p className="text-xs text-slate-400">
              Jobs are created automatically when you upload a source video or generate AI highlights.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-white/[0.08] text-xs font-medium text-slate-400">
                  <th className="py-3 px-5">Video</th>
                  <th className="py-3 px-4">Stage</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Progress</th>
                  <th className="py-3 px-4 text-right">Retries</th>
                  <th className="py-3 px-5 text-right">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06] text-xs">
                {processingJobs.map((job) => {
                  const tone = getStatusTone(job.status);
                  const sourceVideo = sourceVideos.find((v) => v.id === job.sourceVideoId);
                  const segments = transcriptsByJob[job.id];
                  return (
                    <tr key={job.id} className="hover:bg-white/[0.02]">
                      <td className="py-3.5 px-5 max-w-xs">
                        <p className="font-medium text-white truncate">
                          {videoNameMap.get(job.sourceVideoId) || job.sourceVideoId}
                        </p>
                        <p className="text-[11px] text-slate-500 font-mono-tabular truncate">
                          {job.id}
                          {segments && segments.length > 0
                            ? ` · ${segments.length} transcript segments`
                            : ''}
                        </p>
                        {job.errorMessage && (
                          <p className="text-[11px] text-red-400 mt-1">
                            {formatDisplayError(job.errorMessage)}
                          </p>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-slate-300 whitespace-nowrap">
                        {STAGE_LABELS[job.stage] || job.stage.replace('_', ' ')}
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <span className={`font-medium ${tone.textClass}`}>{tone.label}</span>
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono-tabular text-slate-200">
                        <div className="inline-flex items-center gap-2 justify-end">
                          {(job.status === 'running' || job.status === 'queued') && (
                            <span className="w-16 h-1.5 bg-white/[0.06] rounded-full overflow-hidden inline-block">
                              <span
                                className="block h-full bg-blue-500 transition-all duration-300"
                                style={{ width: `${Math.max(8, job.progress)}%` }}
                              />
                            </span>
                          )}
                          <span>{job.progress}%</span>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono-tabular text-slate-400">
                        {job.retryCount}
                      </td>
                      <td className="py-3.5 px-5 text-right font-mono-tabular text-slate-400 whitespace-nowrap">
                        <div className="inline-flex items-center gap-3">
                          <span>{formatTimestamp(job.updatedAt, tz)}</span>
                          {job.status === 'failed' && sourceVideo && (
                            <button
                              type="button"
                              onClick={() => void handleRetryJob(job, sourceVideo)}
                              className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300"
                            >
                              <RefreshCw className="w-3 h-3" />
                              <span>Retry</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
