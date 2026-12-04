import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CalendarClock,
  CheckCircle2,
  ExternalLink,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  UploadCloud,
  Wand2,
  Youtube,
} from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { useStudioData } from '../hooks/useStudioData';
import { updateUserSettings } from '../services/firestoreService';
import type { ScheduleRecord, YouTubePrivacyStatus } from '../types/studio';
import { formatTimestamp, getStatusTone } from '../utils/formatters';

function buildUpcomingSlotDates(preferredSlots: string[], dailyLimit: number, count: number): string[] {
  const slots = preferredSlots.length > 0 ? [...preferredSlots].sort() : ['09:00', '14:00', '19:30'];
  const capPerDay = Math.max(1, Math.min(dailyLimit, slots.length));
  const usableSlots = slots.slice(0, capPerDay);
  const results: string[] = [];
  const nowMs = Date.now();

  for (let dayOffset = 0; dayOffset < 30 && results.length < count; dayOffset++) {
    for (const slot of usableSlots) {
      const [hRaw, mRaw] = slot.split(':');
      const h = Number(hRaw);
      const m = Number(mRaw);
      if (Number.isNaN(h) || Number.isNaN(m)) continue;
      const d = new Date();
      d.setDate(d.getDate() + dayOffset);
      d.setHours(h, m, 0, 0);
      if (d.getTime() > nowMs + 60_000) {
        results.push(d.toISOString());
        if (results.length >= count) break;
      }
    }
  }
  return results;
}

export function PublishingSchedulerPage() {
  const { user } = useAuth();
  const {
    clips,
    clipMetadata,
    schedules,
    youtubeAccounts,
    settings,
    scheduleClipForPublishing,
    toggleSchedulePause,
    cancelOrDeleteSchedule,
    publishClipImmediately,
    syncSchedulerSettings,
    syncSchedulesWithServer,
  } = useStudioData();

  const tz = settings?.timezone || 'Asia/Kolkata';
  const dailyLimit = settings?.dailyLimit ?? 3;
  const preferredSlots = settings?.preferredSlots?.length
    ? settings.preferredSlots
    : ['09:00', '14:00', '19:30'];
  const autoPublishPaused = Boolean(settings?.autoPublishPaused);

  const connectedChannel = useMemo(
    () => youtubeAccounts.find((a) => a.status === 'connected') || null,
    [youtubeAccounts]
  );

  const clipMap = useMemo(() => new Map(clips.map((c) => [c.id, c])), [clips]);
  const metaMap = useMemo(() => new Map(clipMetadata.map((m) => [m.clipId, m])), [clipMetadata]);

  const scheduledClipIds = useMemo(
    () => new Set(schedules.filter((s) => s.status !== 'cancelled').map((s) => s.clipId)),
    [schedules]
  );

  const eligibleClips = useMemo(
    () =>
      clips.filter(
        (c) =>
          c.status === 'completed' &&
          c.publishingStatus !== 'published' &&
          !scheduledClipIds.has(c.id)
      ),
    [clips, scheduledClipIds]
  );

  const defaultLocalTime = useMemo(() => {
    const nextIso = buildUpcomingSlotDates(preferredSlots, dailyLimit, 1)[0] || new Date(Date.now() + 3600_000).toISOString();
    const d = new Date(nextIso);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  }, [preferredSlots, dailyLimit]);

  const [selectedClipId, setSelectedClipId] = useState('');
  const [privacyStatus, setPrivacyStatus] = useState<YouTubePrivacyStatus>('public');
  const [scheduledLocal, setScheduledLocal] = useState(defaultLocalTime);

  const [submitting, setSubmitting] = useState(false);
  const [autoQueueing, setAutoQueueing] = useState(false);
  const [togglingGlobalPause, setTogglingGlobalPause] = useState(false);
  const [busyScheduleId, setBusyScheduleId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  const activeClipId = selectedClipId && eligibleClips.some((c) => c.id === selectedClipId)
    ? selectedClipId
    : eligibleClips[0]?.id || '';

  const buildPayloadForClip = (clipId: string) => {
    const clip = clipMap.get(clipId);
    const meta = metaMap.get(clipId);
    const title = (meta?.title || clip?.title || 'CLIPFORGE AI Short').slice(0, 100);
    const hashtagLine = meta?.hashtags?.join(' ') || '#Shorts';
    const description = [meta?.description || clip?.description || '', hashtagLine]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 2000);
    const tags = Array.from(
      new Set([
        ...(meta?.keywords || []),
        ...(meta?.hashtags?.map((h) => h.replace(/^#/, '')) || []),
        'Shorts',
      ])
    ).slice(0, 20);
    return { clip, title, description, tags };
  };

  const handleScheduleSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    const clip = clipMap.get(activeClipId);
    if (!clip) return;

    const parsedDate = new Date(scheduledLocal || defaultLocalTime);
    if (Number.isNaN(parsedDate.getTime())) {
      setFeedback({ tone: 'error', text: 'Select a valid future date and time.' });
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    try {
      const { title, description, tags } = buildPayloadForClip(clip.id);
      await scheduleClipForPublishing(clip, {
        title,
        description,
        tags,
        privacyStatus,
        scheduledFor: parsedDate.toISOString(),
        timezone: tz,
      });
      setFeedback({
        tone: 'success',
        text: `Scheduled "${title}" for ${parsedDate.toLocaleString()}.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to schedule clip.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAutoScheduleAll = async () => {
    if (eligibleClips.length === 0) return;
    setAutoQueueing(true);
    setFeedback(null);

    try {
      const slotDates = buildUpcomingSlotDates(preferredSlots, dailyLimit, eligibleClips.length);
      let count = 0;
      for (let i = 0; i < eligibleClips.length; i++) {
        const clip = eligibleClips[i];
        const iso = slotDates[i] || new Date(Date.now() + (i + 1) * 3600_000).toISOString();
        const { title, description, tags } = buildPayloadForClip(clip.id);
        await scheduleClipForPublishing(clip, {
          title,
          description,
          tags,
          privacyStatus,
          scheduledFor: iso,
          timezone: tz,
        });
        count += 1;
      }
      setFeedback({
        tone: 'success',
        text: `Auto-scheduled ${count} clip(s) across your preferred slots (${dailyLimit}/day cap).`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Auto-schedule encountered an error.',
      });
    } finally {
      setAutoQueueing(false);
    }
  };

  const handleToggleGlobalPause = async () => {
    if (!user || !settings) return;
    setTogglingGlobalPause(true);
    setFeedback(null);
    try {
      const nextPaused = !autoPublishPaused;
      await updateUserSettings(user.uid, {
        timezone: settings.timezone,
        dailyLimit: settings.dailyLimit,
        preferredSlots: settings.preferredSlots,
        autoPublishPaused: nextPaused,
        defaultSubtitleStyle: settings.defaultSubtitleStyle,
      });
      await syncSchedulerSettings(settings.dailyLimit, nextPaused);
      setFeedback({
        tone: 'success',
        text: nextPaused
          ? 'Automatic background publishing paused.'
          : 'Automatic background publishing resumed.',
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to toggle auto-publish status.',
      });
    } finally {
      setTogglingGlobalPause(false);
    }
  };

  const handlePublishNowFromSchedule = async (item: ScheduleRecord) => {
    const clip = clipMap.get(item.clipId);
    if (!clip) return;
    setBusyScheduleId(item.id);
    setFeedback(null);
    try {
      const { title, description, tags } = buildPayloadForClip(clip.id);
      const res = await publishClipImmediately(clip, {
        title,
        description,
        tags,
        privacyStatus,
      });
      setFeedback({
        tone: 'success',
        text: `Published "${title}" immediately (${res.youtubeUrl}).`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Immediate upload failed.',
      });
    } finally {
      setBusyScheduleId(null);
    }
  };

  const handlePauseToggle = async (item: ScheduleRecord) => {
    setBusyScheduleId(item.id);
    try {
      await toggleSchedulePause(item);
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to update schedule status.',
      });
    } finally {
      setBusyScheduleId(null);
    }
  };

  const handleDelete = async (item: ScheduleRecord) => {
    setBusyScheduleId(item.id);
    try {
      await cancelOrDeleteSchedule(item);
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to delete schedule.',
      });
    } finally {
      setBusyScheduleId(null);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    await syncSchedulesWithServer();
    setRefreshing(false);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
            Publishing Scheduler
          </h2>
          <p className="text-sm text-slate-400">
            Timezone: <span className="text-slate-200 font-mono-tabular">{tz}</span> · Daily cap:{' '}
            <span className="text-slate-200 font-mono-tabular">{dailyLimit}</span> clips/day · Preferred slots:{' '}
            <span className="text-slate-200 font-mono-tabular">{preferredSlots.join(', ')}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={togglingGlobalPause}
            onClick={() => void handleToggleGlobalPause()}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border transition-colors ${
              autoPublishPaused
                ? 'bg-amber-500/15 border-amber-500/40 text-amber-300 hover:bg-amber-500/25'
                : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/25'
            }`}
          >
            {autoPublishPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
            <span>{autoPublishPaused ? 'Queue Paused (Click to Resume)' : 'Auto-Publish Active'}</span>
          </button>

          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-[#12151B] hover:bg-[#191D26] border border-white/[0.08] text-slate-200 rounded-md transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Sync Queue</span>
          </button>

          <Link
            to="/settings"
            className="px-3.5 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded-md transition-colors"
          >
            Cadence Settings
          </Link>
        </div>
      </div>

      {!connectedChannel && (
        <div className="p-4 bg-amber-950/30 border border-amber-500/30 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-xs text-amber-200">
            Connect a YouTube channel before scheduled background uploads can publish.
          </p>
          <Link
            to="/youtube"
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md self-start"
          >
            <Youtube className="w-3.5 h-3.5" />
            <span>Connect YouTube</span>
          </Link>
        </div>
      )}

      {feedback && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center gap-2 ${
            feedback.tone === 'success'
              ? 'bg-emerald-950/35 border-emerald-500/30 text-emerald-300'
              : 'bg-red-950/40 border-red-500/30 text-red-300'
          }`}
        >
          {feedback.tone === 'success' && <CheckCircle2 className="w-4 h-4 shrink-0" />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Schedule Creation Form */}
      <form
        onSubmit={(e) => void handleScheduleSingle(e)}
        className="bg-[#12151B] border border-white/[0.08] rounded-lg p-6 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white">Queue Clip for Publishing</h3>
            <p className="text-xs text-slate-400">
              {eligibleClips.length} unscheduled clip(s) ready · Target:{' '}
              {connectedChannel ? connectedChannel.channelTitle : 'No channel connected'}
            </p>
          </div>
          {eligibleClips.length > 0 && connectedChannel && (
            <button
              type="button"
              disabled={autoQueueing}
              onClick={() => void handleAutoScheduleAll()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-white rounded-md transition-colors disabled:opacity-50 self-start"
            >
              <Wand2 className="w-3.5 h-3.5 text-blue-400" />
              <span>
                {autoQueueing
                  ? 'Queueing All...'
                  : `Auto-Schedule All (${eligibleClips.length})`}
              </span>
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
          <div className="space-y-1.5 md:col-span-2">
            <label htmlFor="schedule-clip" className="block text-xs font-medium text-slate-300">
              Ready Highlight Clip
            </label>
            <select
              id="schedule-clip"
              value={activeClipId}
              onChange={(e) => setSelectedClipId(e.target.value)}
              disabled={eligibleClips.length === 0}
              className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500 disabled:opacity-50"
            >
              {eligibleClips.length === 0 ? (
                <option value="">All generated clips are already queued or published</option>
              ) : (
                eligibleClips.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title} (Score {c.highlightScore}/100)
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="schedule-time" className="block text-xs font-medium text-slate-300">
              Publish Date &amp; Time
            </label>
            <input
              id="schedule-time"
              type="datetime-local"
              value={scheduledLocal}
              onChange={(e) => setScheduledLocal(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="schedule-privacy" className="block text-xs font-medium text-slate-300">
              YouTube Privacy
            </label>
            <div className="flex items-center gap-2">
              <select
                id="schedule-privacy"
                value={privacyStatus}
                onChange={(e) => setPrivacyStatus(e.target.value as YouTubePrivacyStatus)}
                className="flex-1 px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
              >
                <option value="public">Public</option>
                <option value="unlisted">Unlisted</option>
                <option value="private">Private</option>
              </select>

              <button
                type="submit"
                disabled={submitting || !activeClipId || !connectedChannel}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors whitespace-nowrap"
              >
                <CalendarClock className="w-3.5 h-3.5" />
                <span>{submitting ? 'Adding...' : 'Schedule'}</span>
              </button>
            </div>
          </div>
        </div>
      </form>

      {/* Queue List */}
      {schedules.length === 0 ? (
        <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-12 text-center space-y-2">
          <CalendarClock className="w-8 h-8 text-slate-500 mx-auto" />
          <p className="text-sm font-medium text-white">No scheduled publications yet</p>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Pick a clip above to queue an automatic YouTube Short upload at your preferred slot.
          </p>
        </div>
      ) : (
        <div className="bg-[#12151B] border border-white/[0.08] rounded-lg divide-y divide-white/[0.07]">
          {schedules.map((item) => {
            const clip = clipMap.get(item.clipId);
            const meta = metaMap.get(item.clipId);
            const tone = getStatusTone(item.status);
            const isBusy = busyScheduleId === item.id;
            const displayTitle = meta?.title || clip?.title || item.clipId;

            return (
              <div
                key={item.id}
                className="px-5 py-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <Link
                      to={`/editor/${encodeURIComponent(item.clipId)}`}
                      className="text-sm font-medium text-white hover:text-blue-400 truncate"
                    >
                      {displayTitle}
                    </Link>
                    <span className={`text-xs font-medium ${tone.textClass}`}>{tone.label}</span>
                  </div>
                  <p className="text-xs text-slate-400 font-mono-tabular">
                    Scheduled: {formatTimestamp(item.scheduledFor, item.timezone || tz)} ({item.timezone || tz})
                  </p>
                  {item.errorMessage && (
                    <p className="text-xs text-red-400">{item.errorMessage}</p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {item.youtubeVideoId ? (
                    <a
                      href={`https://www.youtube.com/shorts/${encodeURIComponent(item.youtubeVideoId)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-600/20 border border-emerald-500/35 text-emerald-300 rounded hover:bg-emerald-600/30 transition-colors"
                    >
                      <Youtube className="w-3.5 h-3.5" />
                      <span>Watch Short</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={isBusy || !connectedChannel || item.status === 'publishing'}
                        onClick={() => void handlePublishNowFromSchedule(item)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-red-600/20 hover:bg-red-600/30 border border-red-500/30 text-red-300 rounded transition-colors disabled:opacity-50"
                      >
                        <UploadCloud className="w-3.5 h-3.5" />
                        <span>Publish Now</span>
                      </button>

                      <button
                        type="button"
                        disabled={isBusy || item.status === 'publishing'}
                        onClick={() => void handlePauseToggle(item)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded transition-colors disabled:opacity-50"
                      >
                        {item.status === 'paused' ? (
                          <>
                            <Play className="w-3.5 h-3.5" />
                            <span>Resume</span>
                          </>
                        ) : (
                          <>
                            <Pause className="w-3.5 h-3.5" />
                            <span>Pause</span>
                          </>
                        )}
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleDelete(item)}
                    aria-label={`Remove schedule for ${displayTitle}`}
                    className="p-1.5 text-slate-400 hover:text-red-400 disabled:opacity-50 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
