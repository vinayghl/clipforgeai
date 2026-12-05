import React, { useEffect, useState } from 'react';
import { CheckCircle2, Plus, Save, X } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { useStudioData } from '../hooks/useStudioData';
import { updateUserSettings } from '../services/firestoreService';
import {
  BLUEPRINT_CONSTRAINTS,
  type PublishFrequencyMode,
  type SplitMode,
  type SubtitleStyle,
  type YouTubePrivacyStatus,
} from '../types/studio';

const TIMEZONES = [
  'Asia/Kolkata',
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Asia/Singapore',
];

export function SettingsPage() {
  const { user } = useAuth();
  const {
    settings,
    automationSettings,
    musicTracks,
    serverHealth,
    syncSchedulerSettings,
    saveAutomationPreferences,
  } = useStudioData();

  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [dailyLimit, setDailyLimit] = useState(100);
  const [preferredSlots, setPreferredSlots] = useState<string[]>(['09:00', '14:00', '19:30']);
  const [newSlot, setNewSlot] = useState('18:00');
  const [defaultSubtitleStyle, setDefaultSubtitleStyle] = useState<SubtitleStyle>('creator');

  // Full Automation Controls
  const [autoProcessOnUpload, setAutoProcessOnUpload] = useState(true);
  const [autoPublishEnabled, setAutoPublishEnabled] = useState(true);
  const [splitMode, setSplitMode] = useState<SplitMode>('sequential');
  const [sequentialClipSeconds, setSequentialClipSeconds] = useState(60);
  const [splitUntilEnd, setSplitUntilEnd] = useState(true);
  const [unlimitedDailyPublish, setUnlimitedDailyPublish] = useState(true);
  const [autoSubtitlesEnabled, setAutoSubtitlesEnabled] = useState(true);
  const [maxClipsPerVideo, setMaxClipsPerVideo] = useState(60);
  const [minQualityScore, setMinQualityScore] = useState(65);
  const [minClipDuration, setMinClipDuration] = useState(30);
  const [maxClipDuration, setMaxClipDuration] = useState(60);
  const [publishFrequency, setPublishFrequency] = useState<PublishFrequencyMode>('immediate');
  const [uploadSpacingMinutes, setUploadSpacingMinutes] = useState(0);
  const [defaultVisibility, setDefaultVisibility] = useState<YouTubePrivacyStatus>('public');
  const [autoMetadataEnabled, setAutoMetadataEnabled] = useState(true);
  const [backgroundMusicEnabled, setBackgroundMusicEnabled] = useState(false);
  const [defaultMusicTrackId, setDefaultMusicTrackId] = useState('');

  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (settings) {
      setTimezone(settings.timezone || 'Asia/Kolkata');
      setDailyLimit(settings.dailyLimit || 100);
      setPreferredSlots(settings.preferredSlots?.length ? settings.preferredSlots : ['09:00', '14:00', '19:30']);
      setDefaultSubtitleStyle(settings.defaultSubtitleStyle || 'creator');
    }
  }, [settings]);

  useEffect(() => {
    if (!automationSettings) return;
    setAutoProcessOnUpload(automationSettings.autoProcessOnUpload);
    setAutoPublishEnabled(automationSettings.autoPublishEnabled);
    setSplitMode(automationSettings.splitMode === 'ai_highlights' ? 'ai_highlights' : 'sequential');
    setSequentialClipSeconds(automationSettings.sequentialClipSeconds ?? 60);
    setSplitUntilEnd(automationSettings.splitUntilEnd !== false);
    setUnlimitedDailyPublish(automationSettings.unlimitedDailyPublish !== false);
    setAutoSubtitlesEnabled(automationSettings.autoSubtitlesEnabled !== false);
    setMaxClipsPerVideo(automationSettings.maxClipsPerVideo);
    setMinQualityScore(automationSettings.minQualityScore);
    setMinClipDuration(automationSettings.minClipDuration);
    setMaxClipDuration(automationSettings.maxClipDuration);
    setPublishFrequency(automationSettings.publishFrequency);
    setDailyLimit(automationSettings.dailyLimit);
    setUploadSpacingMinutes(automationSettings.uploadSpacingMinutes);
    setDefaultVisibility(automationSettings.defaultVisibility);
    setAutoMetadataEnabled(automationSettings.autoMetadataEnabled);
    setBackgroundMusicEnabled(automationSettings.backgroundMusicEnabled);
    setDefaultMusicTrackId(automationSettings.defaultMusicTrackId || '');
    setDefaultSubtitleStyle(automationSettings.defaultSubtitleStyle || 'creator');
    if (automationSettings.timezone) setTimezone(automationSettings.timezone);
    if (automationSettings.preferredSlots?.length) setPreferredSlots(automationSettings.preferredSlots);
  }, [automationSettings]);

  const handleAddSlot = () => {
    const clean = newSlot.trim();
    if (!clean || preferredSlots.includes(clean)) return;
    if (preferredSlots.length >= BLUEPRINT_CONSTRAINTS.PREFERRED_SLOTS_MAX) {
      setErrorMessage(`Maximum ${BLUEPRINT_CONSTRAINTS.PREFERRED_SLOTS_MAX} preferred slots allowed.`);
      return;
    }
    setPreferredSlots((prev) => [...prev, clean].sort());
  };

  const handleRemoveSlot = (slot: string) => {
    setPreferredSlots((prev) => prev.filter((s) => s !== slot));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setSaving(true);
    setSaveMessage(null);
    setErrorMessage(null);

    try {
      const clampedMinDur = Math.min(55, Math.max(15, minClipDuration));
      const clampedMaxDur = Math.min(60, Math.max(clampedMinDur + 5, maxClipDuration));

      await Promise.all([
        updateUserSettings(user.uid, {
          timezone,
          dailyLimit,
          preferredSlots,
          autoPublishPaused: !autoPublishEnabled,
          defaultSubtitleStyle,
        }),
        saveAutomationPreferences({
          autoProcessOnUpload,
          autoPublishEnabled,
          splitMode,
          sequentialClipSeconds: Math.min(60, Math.max(15, sequentialClipSeconds)),
          splitUntilEnd,
          unlimitedDailyPublish,
          autoSubtitlesEnabled,
          maxClipsPerVideo,
          minQualityScore,
          minClipDuration: clampedMinDur,
          maxClipDuration: clampedMaxDur,
          publishFrequency,
          dailyLimit,
          uploadSpacingMinutes,
          defaultVisibility,
          autoMetadataEnabled,
          backgroundMusicEnabled,
          defaultMusicTrackId,
          defaultSubtitleStyle,
          timezone,
          preferredSlots,
        }),
        syncSchedulerSettings(dailyLimit, !autoPublishEnabled).catch(() => undefined),
      ]);

      setSaveMessage('Automation pipeline & publishing controls saved and active on backend.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to update settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8 max-w-4xl">
      <div className="space-y-1">
        <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
          Automation &amp; Studio Settings
        </h2>
        <p className="text-sm text-slate-400">
          Configure fully autonomous Video-to-YouTube-Shorts rules, clip thresholds, cadence, and server processing defaults.
        </p>
      </div>

      <form
        onSubmit={(e) => void handleSave(e)}
        className="bg-[#12151B] border border-white/[0.08] rounded-lg divide-y divide-white/[0.07]"
      >
        {/* Core Automation Toggles */}
        <div className="p-6 space-y-5">
          <h3 className="text-sm font-semibold text-white">Autonomous Pipeline Controls</h3>

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-white">Auto-Process Immediately on Upload</p>
              <p className="text-xs text-slate-400">
                Start AI highlight detection, vertical reframing, word subtitles, and metadata automatically as soon as upload finishes.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoProcessOnUpload}
              onClick={() => setAutoProcessOnUpload((v) => !v)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md border transition-colors shrink-0 ${
                autoProcessOnUpload
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-white/[0.04] border-white/[0.1] text-slate-300'
              }`}
            >
              {autoProcessOnUpload ? 'ON' : 'OFF'}
            </button>
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-white">Automatic YouTube Publishing</p>
              <p className="text-xs text-slate-400">
                Upload and publish each finished clip immediately after editing &amp; validation without waiting for approval or remaining clips.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoPublishEnabled}
              onClick={() => setAutoPublishEnabled((v) => !v)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md border transition-colors shrink-0 ${
                autoPublishEnabled
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
              }`}
            >
              {autoPublishEnabled ? 'ON' : 'OFF'}
            </button>
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-white">Auto-Generate Highlighted Subtitles</p>
              <p className="text-xs text-slate-400">
                Transcribe speech per clip and burn synchronized subtitles (automatically skipped if video already has captions).
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoSubtitlesEnabled}
              onClick={() => setAutoSubtitlesEnabled((v) => !v)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md border transition-colors shrink-0 ${
                autoSubtitlesEnabled
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-white/[0.04] border-white/[0.1] text-slate-300'
              }`}
            >
              {autoSubtitlesEnabled ? 'ON' : 'OFF'}
            </button>
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-white">Auto-Generate Title, Description &amp; Hashtags</p>
              <p className="text-xs text-slate-400">
                Create SEO-tuned Shorts metadata automatically for each rendered clip before YouTube upload.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoMetadataEnabled}
              onClick={() => setAutoMetadataEnabled((v) => !v)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md border transition-colors shrink-0 ${
                autoMetadataEnabled
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-white/[0.04] border-white/[0.1] text-slate-300'
              }`}
            >
              {autoMetadataEnabled ? 'ON' : 'OFF'}
            </button>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-white">Background Music Mixing</p>
              <p className="text-xs text-slate-400">
                Duck licensed music tracks from your Music Library safely beneath spoken dialogue.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {backgroundMusicEnabled && musicTracks.length > 0 && (
                <select
                  value={defaultMusicTrackId}
                  onChange={(e) => setDefaultMusicTrackId(e.target.value)}
                  className="px-2.5 py-1.5 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                >
                  <option value="">First Available Library Track</option>
                  {musicTracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                role="switch"
                aria-checked={backgroundMusicEnabled}
                onClick={() => setBackgroundMusicEnabled((v) => !v)}
                className={`px-3.5 py-1.5 text-xs font-medium rounded-md border transition-colors ${
                  backgroundMusicEnabled
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                    : 'bg-white/[0.04] border-white/[0.1] text-slate-300'
                }`}
              >
                {backgroundMusicEnabled ? 'ON' : 'OFF'}
              </button>
            </div>
          </div>
        </div>

        {/* Clip Splitting Mode & Bounds */}
        <div className="p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-white">Video Splitting Mode</h3>
              <p className="text-xs text-slate-400">
                Sequential mode cuts consecutive clips back-to-back (0–60s, 60–120s, 120–180s...) until the end without highlight filtering.
              </p>
            </div>
            <div className="inline-flex items-center gap-1 p-1 bg-[#0B0D10] border border-white/[0.08] rounded-md shrink-0">
              <button
                type="button"
                onClick={() => setSplitMode('sequential')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                  splitMode === 'sequential'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Sequential 60s Split
              </button>
              <button
                type="button"
                onClick={() => setSplitMode('ai_highlights')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                  splitMode === 'ai_highlights'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                AI Highlights
              </button>
            </div>
          </div>

          {splitMode === 'sequential' ? (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end">
              <div className="space-y-1.5">
                <label htmlFor="seq-dur-input" className="block text-xs font-medium text-slate-300">
                  Clip Interval (15–60s)
                </label>
                <input
                  id="seq-dur-input"
                  type="number"
                  min={15}
                  max={60}
                  value={sequentialClipSeconds}
                  onChange={(e) => setSequentialClipSeconds(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-slate-300">Split Until End of Video</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={splitUntilEnd}
                  onClick={() => setSplitUntilEnd((v) => !v)}
                  className={`w-full px-3 py-2 text-xs font-medium rounded-md border text-left transition-colors ${
                    splitUntilEnd
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : 'bg-[#0B0D10] border-white/[0.1] text-slate-300'
                  }`}
                >
                  {splitUntilEnd ? 'ON — Full Video (up to 240 clips)' : 'OFF — Respect Max Clips limit'}
                </button>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="max-clips-input" className="block text-xs font-medium text-slate-300">
                  Max Clips / Video (1–240)
                </label>
                <input
                  id="max-clips-input"
                  type="number"
                  min={1}
                  max={240}
                  disabled={splitUntilEnd}
                  value={maxClipsPerVideo}
                  onChange={(e) => setMaxClipsPerVideo(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white disabled:opacity-45 focus:outline-none focus:border-blue-500"
                />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="max-clips-input" className="block text-xs font-medium text-slate-300">
                  Max Clips / Video (1–240)
                </label>
                <input
                  id="max-clips-input"
                  type="number"
                  min={1}
                  max={240}
                  value={maxClipsPerVideo}
                  onChange={(e) => setMaxClipsPerVideo(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="min-score-input" className="block text-xs font-medium text-slate-300">
                  Min Quality Score (1–100)
                </label>
                <input
                  id="min-score-input"
                  type="number"
                  min={1}
                  max={100}
                  value={minQualityScore}
                  onChange={(e) => setMinQualityScore(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="min-dur-input" className="block text-xs font-medium text-slate-300">
                  Min Duration (15–55s)
                </label>
                <input
                  id="min-dur-input"
                  type="number"
                  min={15}
                  max={55}
                  value={minClipDuration}
                  onChange={(e) => setMinClipDuration(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="max-dur-input" className="block text-xs font-medium text-slate-300">
                  Max Duration (20–60s)
                </label>
                <input
                  id="max-dur-input"
                  type="number"
                  min={20}
                  max={60}
                  value={maxClipDuration}
                  onChange={(e) => setMaxClipDuration(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                />
              </div>
            </div>
          )}
        </div>

        {/* Publishing Frequency, Spacing, Visibility, Daily Limit */}
        <div className="p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-white">YouTube Publishing Rules &amp; Cadence</h3>
            <button
              type="button"
              role="switch"
              aria-checked={unlimitedDailyPublish}
              onClick={() => setUnlimitedDailyPublish((v) => !v)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors shrink-0 ${
                unlimitedDailyPublish
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-white/[0.04] border-white/[0.1] text-slate-300'
              }`}
            >
              Back-to-Back Unlimited: {unlimitedDailyPublish ? 'ON' : 'OFF'}
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="freq-select" className="block text-xs font-medium text-slate-300">
                Publishing Frequency
              </label>
              <select
                id="freq-select"
                value={publishFrequency}
                onChange={(e) => setPublishFrequency(e.target.value as PublishFrequencyMode)}
                className="w-full px-3 py-2 text-sm bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
              >
                <option value="immediate">Immediate Streaming</option>
                <option value="spaced">Spaced Interval</option>
                <option value="daily_slots">Preferred Daily Slots</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="spacing-input" className="block text-xs font-medium text-slate-300">
                Upload Spacing (Minutes)
              </label>
              <input
                id="spacing-input"
                type="number"
                min={0}
                max={1440}
                value={uploadSpacingMinutes}
                onChange={(e) => setUploadSpacingMinutes(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="daily-limit-input" className="block text-xs font-medium text-slate-300">
                Max Shorts / Day (1–250)
              </label>
              <input
                id="daily-limit-input"
                type="number"
                min={1}
                max={250}
                disabled={unlimitedDailyPublish}
                value={dailyLimit}
                onChange={(e) => setDailyLimit(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white disabled:opacity-45 focus:outline-none focus:border-blue-500"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="visibility-select" className="block text-xs font-medium text-slate-300">
                Default Visibility
              </label>
              <select
                id="visibility-select"
                value={defaultVisibility}
                onChange={(e) => setDefaultVisibility(e.target.value as YouTubePrivacyStatus)}
                className="w-full px-3 py-2 text-sm bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
              >
                <option value="public">Public</option>
                <option value="unlisted">Unlisted</option>
                <option value="private">Private</option>
              </select>
            </div>
          </div>
          {autoPublishEnabled && !unlimitedDailyPublish && dailyLimit < maxClipsPerVideo && (
            <p className="text-xs text-amber-300">
              Note: Max Shorts / Day ({dailyLimit}) is lower than Max Clips / Video ({maxClipsPerVideo}). Turn on Back-to-Back Unlimited or raise Max Shorts / Day to publish all clips immediately.
            </p>
          )}
        </div>

        {/* Timezone, Slots & Subtitle Preset */}
        <div className="p-6 grid grid-cols-1 sm:grid-cols-2 gap-6">
          <div className="space-y-2">
            <label htmlFor="timezone-select" className="block text-xs font-medium text-slate-300">
              Publishing Timezone
            </label>
            <select
              id="timezone-select"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              className="w-full px-3 py-2 text-sm bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
            >
              {TIMEZONES.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-slate-300">
              Default Highlight Subtitle Style
            </label>
            <div className="inline-flex items-center gap-1 p-1 bg-[#0B0D10] border border-white/[0.08] rounded-md">
              {BLUEPRINT_CONSTRAINTS.SUBTITLE_STYLES.map((style) => (
                <button
                  key={style}
                  type="button"
                  onClick={() => setDefaultSubtitleStyle(style)}
                  className={`px-4 py-1.5 text-xs font-medium rounded transition-colors ${
                    defaultSubtitleStyle === style
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {style.charAt(0).toUpperCase() + style.slice(1)}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="p-6 space-y-3">
          <label className="block text-xs font-medium text-slate-300">
            Preferred Daily Publication Slots ({timezone})
          </label>
          <div className="flex flex-wrap items-center gap-2">
            {preferredSlots.map((slot) => (
              <div
                key={slot}
                className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-slate-200"
              >
                <span>{slot}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveSlot(slot)}
                  aria-label={`Remove slot ${slot}`}
                  className="text-slate-500 hover:text-red-400"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-2 pt-1">
            <input
              type="time"
              value={newSlot}
              onChange={(e) => setNewSlot(e.target.value)}
              className="px-3 py-1.5 text-xs font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
            />
            <button
              type="button"
              onClick={handleAddSlot}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded-md transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Slot</span>
            </button>
          </div>
        </div>

        <div className="px-6 py-4 flex flex-wrap items-center justify-between gap-4 bg-[#0F1217]">
          <div className="text-xs">
            {saveMessage && (
              <span className="inline-flex items-center gap-1.5 text-emerald-400">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{saveMessage}</span>
              </span>
            )}
            {errorMessage && <span className="text-red-400">{errorMessage}</span>}
          </div>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? 'Saving...' : 'Save Automation Settings'}</span>
          </button>
        </div>
      </form>

      {/* Server Storage & FFmpeg Capabilities */}
      <section className="bg-[#12151B] border border-white/[0.08] rounded-lg p-6 space-y-4">
        <h3 className="text-sm font-semibold text-white">Backend Infrastructure</h3>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
          <div>
            <p className="text-slate-400">Storage &amp; Background Worker</p>
            <p className="text-white font-medium mt-1">
              {serverHealth?.storageProvider === 's3'
                ? 'S3-Compatible Object Storage'
                : 'Persistent Server Disk + Autonomous Pipeline'}
            </p>
          </div>
          <div>
            <p className="text-slate-400">FFmpeg / FFprobe Engine</p>
            <p className={`font-medium mt-1 ${serverHealth?.ffmpegAvailable ? 'text-emerald-400' : 'text-amber-400'}`}>
              {serverHealth?.ffmpegAvailable ? 'Available' : 'Checking...'}
            </p>
          </div>
          <div>
            <p className="text-slate-400">Max Upload Size</p>
            <p className="text-white font-mono-tabular font-medium mt-1">
              {serverHealth?.maxUploadSizeMb ?? 2048} MB
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
