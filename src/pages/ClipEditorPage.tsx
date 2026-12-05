import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  CalendarClock,
  Camera,
  CheckCircle2,
  ExternalLink,
  Music,
  Save,
  Scissors,
  Sliders,
  Sparkles,
  UploadCloud,
  Youtube,
} from 'lucide-react';
import { useStudioData } from '../hooks/useStudioData';
import type { SubtitleStyle, VerticalFramingMode, YouTubePrivacyStatus } from '../types/studio';
import { formatDuration } from '../utils/formatters';

function getNextPreferredIso(preferredSlots: string[]): string {
  const cleanSlots = preferredSlots.length > 0 ? preferredSlots : ['09:00', '14:00', '19:30'];
  const now = new Date();
  for (let dayOffset = 0; dayOffset <= 2; dayOffset++) {
    for (const slot of cleanSlots) {
      const [hRaw, mRaw] = slot.split(':');
      const h = Number(hRaw);
      const m = Number(mRaw);
      if (Number.isNaN(h) || Number.isNaN(m)) continue;
      const candidate = new Date(now);
      candidate.setDate(now.getDate() + dayOffset);
      candidate.setHours(h, m, 0, 0);
      if (candidate.getTime() > now.getTime() + 60_000) {
        return candidate.toISOString();
      }
    }
  }
  return new Date(now.getTime() + 30 * 60_000).toISOString();
}

export function ClipEditorPage() {
  const { clipId } = useParams<{ clipId: string }>();
  const navigate = useNavigate();
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const {
    clips,
    sourceVideos,
    clipMetadata,
    musicTracks,
    schedules,
    publishingLogs,
    youtubeAccounts,
    settings,
    autoPipelineJobs,
    mediaTokens,
    mediaVersions,
    ensureClipMediaToken,
    renderEditedClip,
    updateClipThumbnailFrame,
    generateAndSaveClipMetadata,
    saveClipMetadata,
    publishClipImmediately,
    scheduleClipForPublishing,
  } = useStudioData();

  const activeClip = useMemo(() => {
    if (clipId) {
      return clips.find((c) => c.id === clipId) || null;
    }
    return clips[0] || null;
  }, [clipId, clips]);

  const parentVideo = useMemo(
    () => (activeClip ? sourceVideos.find((v) => v.id === activeClip.sourceVideoId) || null : null),
    [activeClip, sourceVideos]
  );

  const savedMetadata = useMemo(
    () => (activeClip ? clipMetadata.find((m) => m.clipId === activeClip.id) || null : null),
    [activeClip, clipMetadata]
  );

  const connectedChannel = useMemo(
    () => youtubeAccounts.find((a) => a.status === 'connected') || null,
    [youtubeAccounts]
  );

  const publishedYoutubeId = useMemo(() => {
    if (!activeClip) return '';
    const sch = schedules.find((s) => s.clipId === activeClip.id && s.youtubeVideoId);
    if (sch?.youtubeVideoId) return sch.youtubeVideoId;
    const log = publishingLogs.find((l) => l.clipId === activeClip.id && l.youtubeVideoId);
    return log?.youtubeVideoId || '';
  }, [activeClip, publishingLogs, schedules]);

  // Render & Timeline state
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [startTime, setStartTime] = useState(0);
  const [endTime, setEndTime] = useState(30);
  const [framingMode, setFramingMode] = useState<VerticalFramingMode>('crop_center');
  const [subtitleStyle, setSubtitleStyle] = useState<SubtitleStyle>(
    settings?.defaultSubtitleStyle || 'clean'
  );
  const [burnSubtitles, setBurnSubtitles] = useState(true);
  const [captionText, setCaptionText] = useState('');
  const [musicTrackId, setMusicTrackId] = useState('');
  const [musicVolume, setMusicVolume] = useState(0.2);
  const [thumbTimestamp, setThumbTimestamp] = useState(1);

  // YouTube SEO & Publishing state
  const [ytTitle, setYtTitle] = useState('');
  const [ytDescription, setYtDescription] = useState('');
  const [ytHashtagsText, setYtHashtagsText] = useState('#Shorts');
  const [ytKeywordsText, setYtKeywordsText] = useState('YouTube Shorts, Highlights');
  const [privacyStatus, setPrivacyStatus] = useState<YouTubePrivacyStatus>('private');
  const [scheduleDatetimeLocal, setScheduleDatetimeLocal] = useState('');

  // Operation status
  const [rendering, setRendering] = useState(false);
  const [capturingThumb, setCapturingThumb] = useState(false);
  const [generatingMeta, setGeneratingMeta] = useState(false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [publishingNow, setPublishingNow] = useState(false);
  const [schedulingClip, setSchedulingClip] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!activeClip) return;
    setTitle(activeClip.title);
    setDescription(activeClip.description || '');
    setStartTime(Number(activeClip.startTime.toFixed(1)));
    setEndTime(Number(activeClip.endTime.toFixed(1)));
    setThumbTimestamp(Number(Math.min(activeClip.duration * 0.25, activeClip.duration).toFixed(1)));
    setCaptionText((prev) =>
      prev.trim() ? prev : activeClip.description || activeClip.title || ''
    );
    setSubtitleStyle(settings?.defaultSubtitleStyle || 'clean');

    const isWidescreen = Boolean(
      parentVideo?.width && parentVideo?.height && parentVideo.width / parentVideo.height >= 1.35
    );
    setFramingMode(isWidescreen ? 'blur_backdrop' : 'crop_center');

    const matchingAutoJob = autoPipelineJobs.find((j) => j.sourceVideoId === activeClip.sourceVideoId);
    setBurnSubtitles(matchingAutoJob?.hasExistingCaptions ? false : true);

    const defaultIso = getNextPreferredIso(settings?.preferredSlots || ['09:00', '14:00', '19:30']);
    const d = new Date(defaultIso);
    const localStr = new Date(d.getTime() - d.getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 16);
    setScheduleDatetimeLocal(localStr);

    if (!mediaTokens[activeClip.id]) {
      void ensureClipMediaToken(activeClip.id).catch(() => undefined);
    }
  }, [activeClip?.id]);

  useEffect(() => {
    if (!activeClip) return;
    if (savedMetadata) {
      setYtTitle(savedMetadata.title);
      setYtDescription(savedMetadata.description);
      setYtHashtagsText(savedMetadata.hashtags.join(' '));
      setYtKeywordsText(savedMetadata.keywords.join(', '));
    } else {
      setYtTitle(activeClip.title.slice(0, 100));
      setYtDescription(activeClip.description || '');
      setYtHashtagsText('#Shorts #ClipForge');
      setYtKeywordsText('Shorts, Highlights, VideoClip');
    }
  }, [activeClip, savedMetadata]);

  const maxSourceDuration = useMemo(() => {
    if (parentVideo?.duration && parentVideo.duration > 0) {
      return parentVideo.duration;
    }
    return activeClip ? Math.max(activeClip.endTime, 120) : 120;
  }, [activeClip, parentVideo]);

  const parseHashtags = (raw: string): string[] =>
    raw
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => (s.startsWith('#') ? s : `#${s}`))
      .slice(0, 15);

  const parseKeywords = (raw: string): string[] =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 20);

  const handleRenderVertical = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeClip) return;

    const cleanStart = Math.max(0, startTime);
    const cleanEnd = Math.min(maxSourceDuration, Math.max(cleanStart + 2, endTime));
    setRendering(true);
    setFeedback(null);

    try {
      await renderEditedClip(activeClip, {
        sourceVideoId: activeClip.sourceVideoId,
        title: title.trim() || activeClip.title,
        description: description.trim(),
        startTime: cleanStart,
        endTime: cleanEnd,
        framingMode,
        subtitleStyle,
        burnSubtitles,
        captionText,
        ...(musicTrackId ? { musicTrackId, musicVolume } : {}),
        thumbnailTimestamp: thumbTimestamp,
      });
      setFeedback({
        tone: 'success',
        text: 'Rendered 1080×1920 vertical 9:16 MP4 with FFmpeg and updated preview.',
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Vertical render failed.',
      });
    } finally {
      setRendering(false);
    }
  };

  const handleCaptureThumbnail = async (useVideoCurrentTime: boolean) => {
    if (!activeClip) return;
    const rawTime =
      useVideoCurrentTime && videoRef.current
        ? videoRef.current.currentTime
        : thumbTimestamp;
    const clamped = Math.max(0, Math.min(activeClip.duration, Number(rawTime) || 0));
    setThumbTimestamp(Number(clamped.toFixed(1)));
    setCapturingThumb(true);
    setFeedback(null);

    try {
      await updateClipThumbnailFrame(activeClip, clamped);
      setFeedback({
        tone: 'success',
        text: `Captured thumbnail frame at ${clamped.toFixed(1)}s.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to capture thumbnail.',
      });
    } finally {
      setCapturingThumb(false);
    }
  };

  const handleGenerateMetadata = async () => {
    if (!activeClip) return;
    setGeneratingMeta(true);
    setFeedback(null);
    try {
      const generated = await generateAndSaveClipMetadata(activeClip, {
        transcriptSnippet: captionText || activeClip.description,
      });
      setYtTitle(generated.title);
      setYtDescription(generated.description);
      setYtHashtagsText(generated.hashtags.join(' '));
      setYtKeywordsText(generated.keywords.join(', '));
      setFeedback({
        tone: 'success',
        text: 'Generated YouTube title, description, hashtags, and SEO keywords with Gemini.',
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'AI metadata generation failed.',
      });
    } finally {
      setGeneratingMeta(false);
    }
  };

  const handleSaveMetadata = async () => {
    if (!activeClip) return;
    setSavingMeta(true);
    setFeedback(null);
    try {
      await saveClipMetadata(activeClip.id, {
        title: ytTitle.trim() || activeClip.title,
        description: ytDescription.trim(),
        hashtags: parseHashtags(ytHashtagsText),
        keywords: parseKeywords(ytKeywordsText),
      });
      setFeedback({ tone: 'success', text: 'YouTube metadata saved to Cloud Firestore.' });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to save metadata.',
      });
    } finally {
      setSavingMeta(false);
    }
  };

  const buildPublishPayload = () => {
    const hashtags = parseHashtags(ytHashtagsText);
    const keywords = parseKeywords(ytKeywordsText);
    const hashtagLine = hashtags.join(' ');
    const fullDescription = [ytDescription.trim(), hashtagLine].filter(Boolean).join('\n\n').slice(0, 4500);
    return {
      title: (ytTitle.trim() || activeClip?.title || 'CLIPFORGE AI Short').slice(0, 100),
      description: fullDescription,
      tags: Array.from(
        new Set([
          ...keywords,
          ...hashtags.map((h) => h.replace(/^#/, '')),
          'Shorts',
        ])
      ).slice(0, 20),
      privacyStatus,
    };
  };

  const handlePublishNow = async () => {
    if (!activeClip) return;
    setPublishingNow(true);
    setFeedback(null);
    try {
      const payload = buildPublishPayload();
      const result = await publishClipImmediately(activeClip, payload);
      setFeedback({
        tone: 'success',
        text: `Published to YouTube (${result.privacyStatus}): ${result.youtubeUrl}`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'YouTube upload failed.',
      });
    } finally {
      setPublishingNow(false);
    }
  };

  const handleScheduleClip = async () => {
    if (!activeClip || !scheduleDatetimeLocal) return;
    const scheduledDate = new Date(scheduleDatetimeLocal);
    if (Number.isNaN(scheduledDate.getTime())) {
      setFeedback({ tone: 'error', text: 'Please select a valid date and time.' });
      return;
    }

    setSchedulingClip(true);
    setFeedback(null);
    try {
      const payload = buildPublishPayload();
      await scheduleClipForPublishing(activeClip, {
        ...payload,
        scheduledFor: scheduledDate.toISOString(),
        timezone: settings?.timezone || 'Asia/Kolkata',
      });
      setFeedback({
        tone: 'success',
        text: `Queued in Publishing Scheduler for ${scheduledDate.toLocaleString()}.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to schedule clip.',
      });
    } finally {
      setSchedulingClip(false);
    }
  };

  if (clips.length === 0) {
    return (
      <div className="space-y-6">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-white tracking-tight">Clip Editor</h2>
          <p className="text-sm text-slate-400">
            Vertical 9:16 framing, burned-in subtitle presets, background music ducking, and direct YouTube publishing.
          </p>
        </div>
        <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-12 text-center space-y-3">
          <Sliders className="w-9 h-9 text-slate-500 mx-auto" />
          <p className="text-sm font-medium text-white">No highlight clips available to edit</p>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Upload a video and run AI highlight detection first, then open any generated clip in the editor.
          </p>
          <Link
            to="/library"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
          >
            <Scissors className="w-3.5 h-3.5" />
            <span>Go to Video Library</span>
          </Link>
        </div>
      </div>
    );
  }

  if (!activeClip) {
    return (
      <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-10 text-center space-y-3">
        <p className="text-sm font-medium text-white">Requested clip was not found</p>
        <Link
          to="/clips"
          className="inline-flex items-center px-4 py-2 text-xs font-medium bg-blue-600 text-white rounded-md"
        >
          Back to My Clips
        </Link>
      </div>
    );
  }

  const clipToken = mediaTokens[activeClip.id];
  const clipVersion = mediaVersions[activeClip.id] || 1;
  const streamUrl = clipToken
    ? `/api/clips/${encodeURIComponent(activeClip.id)}/stream?token=${encodeURIComponent(clipToken)}&v=${clipVersion}`
    : '';
  const thumbUrl = clipToken
    ? `/api/clips/${encodeURIComponent(activeClip.id)}/thumbnail?token=${encodeURIComponent(clipToken)}&v=${clipVersion}`
    : '';

  return (
    <div className="space-y-6">
      {/* Header & Clip Switcher */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
            Clip Editor
          </h2>
          <p className="text-sm text-slate-400">
            Re-render 1080×1920 vertical Shorts with FFmpeg framing, ASS subtitles, speech-ducked music, and AI YouTube SEO.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <select
            value={activeClip.id}
            onChange={(e) => navigate(`/editor/${encodeURIComponent(e.target.value)}`)}
            aria-label="Select clip to edit"
            className="px-3 py-2 text-xs bg-[#12151B] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500 max-w-xs"
          >
            {clips.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title} ({formatDuration(c.duration)})
              </option>
            ))}
          </select>

          <Link
            to="/clips"
            className="px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#12151B] hover:bg-[#191D26] border border-white/[0.08] rounded-md transition-colors"
          >
            All Clips
          </Link>
          <Link
            to="/scheduler"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#12151B] hover:bg-[#191D26] border border-white/[0.08] rounded-md transition-colors"
          >
            <CalendarClock className="w-3.5 h-3.5" />
            <span>Scheduler</span>
          </Link>
        </div>
      </div>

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

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left Stage: Vertical 9:16 Video & Thumbnail Capture */}
        <section className="xl:col-span-5 bg-[#12151B] border border-white/[0.08] rounded-lg p-5 space-y-5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>9:16 Vertical Preview (1080×1920)</span>
            <span className="font-mono-tabular text-slate-200">
              {formatDuration(activeClip.startTime)}–{formatDuration(activeClip.endTime)} ·{' '}
              {formatDuration(activeClip.duration)}
            </span>
          </div>

          <div className="bg-[#07080A] border border-white/[0.06] rounded-md p-3 flex justify-center">
            <div className="w-full max-w-[290px] aspect-[9/16] bg-black rounded overflow-hidden flex items-center justify-center">
              {streamUrl ? (
                <video
                  ref={videoRef}
                  key={streamUrl}
                  src={streamUrl}
                  controls
                  playsInline
                  preload="metadata"
                  className="w-full h-full object-contain"
                />
              ) : (
                <p className="text-xs text-slate-500">Loading clip stream...</p>
              )}
            </div>
          </div>

          {/* Frame-accurate thumbnail selector */}
          <div className="pt-4 border-t border-white/[0.07] space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-white">Frame-Accurate Thumbnail</h3>
                <p className="text-[11px] text-slate-400">
                  Capture the active playback frame or specify a timestamp for YouTube cover upload.
                </p>
              </div>
              {thumbUrl && (
                <img
                  src={thumbUrl}
                  alt="Clip thumbnail cover"
                  referrerPolicy="no-referrer"
                  className="w-12 h-20 object-cover rounded border border-white/[0.1] bg-black shrink-0"
                />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="number"
                step="0.1"
                min={0}
                max={Math.max(0.5, activeClip.duration)}
                value={thumbTimestamp}
                onChange={(e) => setThumbTimestamp(Number(e.target.value))}
                aria-label="Thumbnail timestamp in seconds"
                className="w-24 px-2.5 py-1.5 text-xs font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded text-white"
              />
              <button
                type="button"
                disabled={capturingThumb}
                onClick={() => void handleCaptureThumbnail(false)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded transition-colors disabled:opacity-50"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>{capturingThumb ? 'Capturing...' : 'Capture Timestamp'}</span>
              </button>
              <button
                type="button"
                disabled={capturingThumb}
                onClick={() => void handleCaptureThumbnail(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600/20 hover:bg-blue-600/30 border border-blue-500/30 text-blue-300 rounded transition-colors disabled:opacity-50"
              >
                <span>Use Video Frame</span>
              </button>
            </div>
          </div>
        </section>

        {/* Right Controls: FFmpeg Render + AI Metadata & YouTube Publish */}
        <div className="xl:col-span-7 space-y-6">
          {/* Render Controls */}
          <form
            onSubmit={(e) => void handleRenderVertical(e)}
            className="bg-[#12151B] border border-white/[0.08] rounded-lg p-6 space-y-5"
          >
            <div className="flex items-center justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold text-white">FFmpeg 9:16 Render &amp; Captions</h3>
                <p className="text-xs text-slate-400">
                  Source recording: {parentVideo?.originalName || activeClip.sourceVideoId}
                </p>
              </div>
              {activeClip.publishingStatus === 'published' && (
                <span className="text-xs font-medium text-emerald-400">Published on YouTube</span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5 sm:col-span-2">
                <label htmlFor="clip-title" className="block text-xs font-medium text-slate-300">
                  Clip Title
                </label>
                <input
                  id="clip-title"
                  type="text"
                  maxLength={150}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  disabled={activeClip.publishingStatus === 'published'}
                  className="w-full px-3 py-2 text-sm bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500 disabled:opacity-60"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="clip-start" className="block text-xs font-medium text-slate-300">
                  Start Time (seconds)
                </label>
                <input
                  id="clip-start"
                  type="number"
                  step="0.5"
                  min={0}
                  max={Math.max(0, maxSourceDuration - 2)}
                  value={startTime}
                  onChange={(e) => setStartTime(Number(e.target.value))}
                  disabled={activeClip.publishingStatus === 'published'}
                  className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500 disabled:opacity-60"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="clip-end" className="block text-xs font-medium text-slate-300">
                  End Time (seconds · max {maxSourceDuration.toFixed(1)}s)
                </label>
                <input
                  id="clip-end"
                  type="number"
                  step="0.5"
                  min={Math.min(maxSourceDuration, startTime + 2)}
                  max={maxSourceDuration}
                  value={endTime}
                  onChange={(e) => setEndTime(Number(e.target.value))}
                  disabled={activeClip.publishingStatus === 'published'}
                  className="w-full px-3 py-2 text-sm font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500 disabled:opacity-60"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <span className="block text-xs font-medium text-slate-300">9:16 Vertical Framing</span>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setFramingMode('crop_center')}
                    className={`px-3 py-2 text-xs font-medium rounded border transition-colors ${
                      framingMode === 'crop_center'
                        ? 'bg-blue-600 border-blue-500 text-white'
                        : 'bg-[#0B0D10] border-white/[0.08] text-slate-300 hover:text-white'
                    }`}
                  >
                    Center Crop
                  </button>
                  <button
                    type="button"
                    onClick={() => setFramingMode('blur_backdrop')}
                    className={`px-3 py-2 text-xs font-medium rounded border transition-colors ${
                      framingMode === 'blur_backdrop'
                        ? 'bg-blue-600 border-blue-500 text-white'
                        : 'bg-[#0B0D10] border-white/[0.08] text-slate-300 hover:text-white'
                    }`}
                  >
                    Blur Backdrop (No Zoom)
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-300">ASS Subtitle Preset</span>
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={burnSubtitles}
                      onChange={(e) => setBurnSubtitles(e.target.checked)}
                      className="rounded border-white/20 bg-[#0B0D10] text-blue-600"
                    />
                    <span>Burn captions</span>
                  </label>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {(['clean', 'creator', 'minimal'] as SubtitleStyle[]).map((style) => (
                    <button
                      key={style}
                      type="button"
                      onClick={() => setSubtitleStyle(style)}
                      className={`px-2.5 py-2 text-xs font-medium rounded border transition-colors ${
                        subtitleStyle === style
                          ? 'bg-blue-600 border-blue-500 text-white'
                          : 'bg-[#0B0D10] border-white/[0.08] text-slate-300 hover:text-white'
                      }`}
                    >
                      {style.charAt(0).toUpperCase() + style.slice(1)}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {burnSubtitles && (
              <div className="space-y-1.5">
                <label htmlFor="caption-lines" className="block text-xs font-medium text-slate-300">
                  Subtitle Lines (each line is evenly timed across the clip)
                </label>
                <textarea
                  id="caption-lines"
                  rows={3}
                  value={captionText}
                  onChange={(e) => setCaptionText(e.target.value)}
                  placeholder="Enter one caption phrase per line..."
                  className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500 leading-relaxed"
                />
              </div>
            )}

            {/* Background Music + Ducking */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-white/[0.06]">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="music-select" className="text-xs font-medium text-slate-300">
                    Background Music (Sidechain Ducked)
                  </label>
                  <Link to="/music" className="text-[11px] text-blue-400 hover:text-blue-300 inline-flex items-center gap-1">
                    <Music className="w-3 h-3" />
                    <span>Library</span>
                  </Link>
                </div>
                <select
                  id="music-select"
                  value={musicTrackId}
                  onChange={(e) => setMusicTrackId(e.target.value)}
                  className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                >
                  <option value="">No background music (original speech only)</option>
                  {musicTracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title} — {t.artist} ({t.mood}, {t.bpm} BPM)
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="music-vol" className="font-medium text-slate-300">
                    Background Music Level
                  </label>
                  <span className="font-mono-tabular text-slate-200">
                    {Math.round(musicVolume * 100)}%
                  </span>
                </div>
                <input
                  id="music-vol"
                  type="range"
                  min={0.04}
                  max={0.5}
                  step={0.02}
                  disabled={!musicTrackId}
                  value={musicVolume}
                  onChange={(e) => setMusicVolume(Number(e.target.value))}
                  className="w-full accent-blue-600 disabled:opacity-40"
                />
              </div>
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="submit"
                disabled={rendering}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors"
              >
                <Sliders className="w-3.5 h-3.5" />
                <span>{rendering ? 'Rendering 9:16 Video...' : 'Render 9:16 Vertical Clip'}</span>
              </button>
            </div>
          </form>

          {/* AI Metadata & YouTube Publishing */}
          <section className="bg-[#12151B] border border-white/[0.08] rounded-lg p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-white">
                  YouTube Metadata &amp; Publishing
                </h3>
                <p className="text-xs text-slate-400">
                  {connectedChannel
                    ? `Target channel: ${connectedChannel.channelTitle}`
                    : 'No YouTube channel connected yet.'}
                </p>
              </div>
              <button
                type="button"
                disabled={generatingMeta}
                onClick={() => void handleGenerateMetadata()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-white rounded-md transition-colors disabled:opacity-50 self-start"
              >
                <Sparkles className="w-3.5 h-3.5 text-blue-400" />
                <span>{generatingMeta ? 'Generating...' : 'Generate SEO with AI'}</span>
              </button>
            </div>

            <div className="space-y-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="yt-title" className="font-medium text-slate-300">
                    YouTube Short Title
                  </label>
                  <span className="font-mono-tabular text-slate-500">{ytTitle.length}/100</span>
                </div>
                <input
                  id="yt-title"
                  type="text"
                  maxLength={100}
                  value={ytTitle}
                  onChange={(e) => setYtTitle(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="yt-desc" className="block text-xs font-medium text-slate-300">
                  YouTube Description
                </label>
                <textarea
                  id="yt-desc"
                  rows={3}
                  maxLength={2000}
                  value={ytDescription}
                  onChange={(e) => setYtDescription(e.target.value)}
                  className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500 leading-relaxed"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="yt-hashtags" className="block text-xs font-medium text-slate-300">
                    Hashtags (space-separated)
                  </label>
                  <input
                    id="yt-hashtags"
                    type="text"
                    value={ytHashtagsText}
                    onChange={(e) => setYtHashtagsText(e.target.value)}
                    placeholder="#Shorts #Tech #Podcast"
                    className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="yt-keywords" className="block text-xs font-medium text-slate-300">
                    SEO Keywords (comma-separated)
                  </label>
                  <input
                    id="yt-keywords"
                    type="text"
                    value={ytKeywordsText}
                    onChange={(e) => setYtKeywordsText(e.target.value)}
                    placeholder="productivity, workflow, creator"
                    className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>
            </div>

            <div className="pt-4 border-t border-white/[0.07] space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  disabled={savingMeta}
                  onClick={() => void handleSaveMetadata()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded-md transition-colors disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{savingMeta ? 'Saving...' : 'Save Metadata'}</span>
                </button>

                {publishedYoutubeId ? (
                  <a
                    href={`https://www.youtube.com/shorts/${encodeURIComponent(publishedYoutubeId)}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-600/20 border border-emerald-500/40 text-emerald-300 rounded-md hover:bg-emerald-600/30 transition-colors"
                  >
                    <Youtube className="w-3.5 h-3.5" />
                    <span>Watch Published Short</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                ) : connectedChannel ? (
                  <div className="flex flex-wrap items-center gap-2.5">
                    <select
                      value={privacyStatus}
                      onChange={(e) => setPrivacyStatus(e.target.value as YouTubePrivacyStatus)}
                      aria-label="YouTube upload privacy"
                      className="px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white"
                    >
                      <option value="private">Private</option>
                      <option value="unlisted">Unlisted</option>
                      <option value="public">Public</option>
                    </select>

                    <button
                      type="button"
                      disabled={publishingNow || activeClip.publishingStatus === 'published'}
                      onClick={() => void handlePublishNow()}
                      className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white rounded-md transition-colors"
                    >
                      <UploadCloud className="w-3.5 h-3.5" />
                      <span>{publishingNow ? 'Uploading to YouTube...' : 'Publish to YouTube Now'}</span>
                    </button>
                  </div>
                ) : (
                  <Link
                    to="/youtube"
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
                  >
                    <Youtube className="w-3.5 h-3.5" />
                    <span>Connect YouTube Channel</span>
                  </Link>
                )}
              </div>

              {!publishedYoutubeId && connectedChannel && (
                <div className="p-3.5 bg-[#0B0D10] border border-white/[0.06] rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="text-xs text-slate-400">
                    Queue in background scheduler ({settings?.timezone || 'Asia/Kolkata'}):
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="datetime-local"
                      value={scheduleDatetimeLocal}
                      onChange={(e) => setScheduleDatetimeLocal(e.target.value)}
                      className="px-2.5 py-1.5 text-xs font-mono-tabular bg-[#12151B] border border-white/[0.1] rounded text-white"
                    />
                    <button
                      type="button"
                      disabled={schedulingClip}
                      onClick={() => void handleScheduleClip()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white/[0.08] hover:bg-white/[0.14] text-white rounded transition-colors disabled:opacity-50"
                    >
                      <CalendarClock className="w-3.5 h-3.5" />
                      <span>{schedulingClip ? 'Scheduling...' : 'Queue Slot'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
