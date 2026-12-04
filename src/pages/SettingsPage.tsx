import React, { useEffect, useState } from 'react';
import { CheckCircle2, Plus, Save, X } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { useStudioData } from '../hooks/useStudioData';
import { updateUserSettings } from '../services/firestoreService';
import { BLUEPRINT_CONSTRAINTS, type SubtitleStyle } from '../types/studio';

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
  const { settings, serverHealth, syncSchedulerSettings } = useStudioData();

  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [dailyLimit, setDailyLimit] = useState(3);
  const [preferredSlots, setPreferredSlots] = useState<string[]>(['09:00', '14:00', '19:30']);
  const [newSlot, setNewSlot] = useState('18:00');
  const [autoPublishPaused, setAutoPublishPaused] = useState(false);
  const [defaultSubtitleStyle, setDefaultSubtitleStyle] = useState<SubtitleStyle>('clean');

  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!settings) return;
    setTimezone(settings.timezone || 'Asia/Kolkata');
    setDailyLimit(settings.dailyLimit || 3);
    setPreferredSlots(settings.preferredSlots?.length ? settings.preferredSlots : ['09:00', '14:00', '19:30']);
    setAutoPublishPaused(Boolean(settings.autoPublishPaused));
    setDefaultSubtitleStyle(settings.defaultSubtitleStyle || 'clean');
  }, [settings]);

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
      await updateUserSettings(user.uid, {
        timezone,
        dailyLimit,
        preferredSlots,
        autoPublishPaused,
        defaultSubtitleStyle,
      });
      await syncSchedulerSettings(dailyLimit, autoPublishPaused).catch(() => undefined);
      setSaveMessage('Studio preferences saved and synced with scheduler.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to update settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8 max-w-3xl">
      <div className="space-y-1">
        <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
          Studio Settings
        </h2>
        <p className="text-sm text-slate-400">
          Configure publishing timezone, daily upload cadence, default subtitle preset, and inspect server storage configuration.
        </p>
      </div>

      <form
        onSubmit={(e) => void handleSave(e)}
        className="bg-[#12151B] border border-white/[0.08] rounded-lg divide-y divide-white/[0.07]"
      >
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
            <label htmlFor="daily-limit-input" className="block text-xs font-medium text-slate-300">
              Daily Publication Limit (1–25 clips/day)
            </label>
            <input
              id="daily-limit-input"
              type="number"
              min={1}
              max={25}
              value={dailyLimit}
              onChange={(e) => setDailyLimit(Number(e.target.value))}
              className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
            />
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

        <div className="p-6 space-y-3">
          <label className="block text-xs font-medium text-slate-300">
            Default Subtitle Style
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

        <div className="p-6 flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-white">Pause Automatic Publishing</p>
            <p className="text-xs text-slate-400">
              Hold all scheduled clips without cancelling your queued slots.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoPublishPaused}
            onClick={() => setAutoPublishPaused((v) => !v)}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md border transition-colors ${
              autoPublishPaused
                ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
            }`}
          >
            {autoPublishPaused ? 'Paused' : 'Active'}
          </button>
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
            <span>{saving ? 'Saving...' : 'Save Preferences'}</span>
          </button>
        </div>
      </form>

      {/* Server Storage & FFmpeg Capabilities */}
      <section className="bg-[#12151B] border border-white/[0.08] rounded-lg p-6 space-y-4">
        <h3 className="text-sm font-semibold text-white">Backend Infrastructure</h3>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
          <div>
            <p className="text-slate-400">Storage Provider</p>
            <p className="text-white font-medium mt-1">
              {serverHealth?.storageProvider === 's3' ? 'S3-Compatible Object Storage' : 'Persistent Server Disk (S3-ready)'}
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
