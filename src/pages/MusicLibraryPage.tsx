import React, { useRef, useState } from 'react';
import { Music, Pause, Play, Trash2, Upload } from 'lucide-react';
import { useStudioData } from '../hooks/useStudioData';
import type { MusicTrackRecord } from '../types/studio';
import { formatDuration, formatTimestamp } from '../utils/formatters';

const MOOD_OPTIONS = ['Upbeat', 'Cinematic', 'Lo-Fi', 'Electronic', 'Corporate', 'Ambient'];

export function MusicLibraryPage() {
  const {
    musicTracks,
    uploadMusicTrack,
    deleteMusicTrack,
    ensureMusicMediaToken,
    mediaTokens,
    settings,
  } = useStudioData();

  const tz = settings?.timezone || 'Asia/Kolkata';
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('Studio Royalty-Free');
  const [mood, setMood] = useState('Upbeat');
  const [bpm, setBpm] = useState(120);
  const [licenseType, setLicenseType] = useState('Royalty-Free Commercial');

  const [uploading, setUploading] = useState(false);
  const [playingTrackId, setPlayingTrackId] = useState<string | null>(null);
  const [busyDeleteId, setBusyDeleteId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(
    null
  );

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] || null;
    setSelectedFile(file);
    if (file && !title.trim()) {
      const stripped = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      setTitle(stripped.slice(0, 100));
    }
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      setStatusMessage({ tone: 'error', text: 'Select an MP3, WAV, M4A, AAC, or OGG audio file first.' });
      return;
    }

    setUploading(true);
    setStatusMessage(null);
    try {
      await uploadMusicTrack(selectedFile, {
        title: title.trim() || selectedFile.name,
        artist: artist.trim() || 'Creator Studio',
        mood,
        bpm,
        licenseType: licenseType.trim() || 'Royalty-Free Commercial',
      });
      setSelectedFile(null);
      setTitle('');
      setStatusMessage({
        tone: 'success',
        text: 'Track uploaded, inspected with FFprobe, and added to your Music Library.',
      });
    } catch (err) {
      setStatusMessage({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to upload music track.',
      });
    } finally {
      setUploading(false);
    }
  };

  const handleTogglePlay = async (track: MusicTrackRecord) => {
    const audioEl = audioRef.current;
    if (!audioEl) return;

    if (playingTrackId === track.id) {
      audioEl.pause();
      setPlayingTrackId(null);
      return;
    }

    try {
      const token = mediaTokens[track.id] || (await ensureMusicMediaToken(track.id));
      audioEl.src = `/api/music/${encodeURIComponent(track.id)}/stream?token=${encodeURIComponent(token)}`;
      await audioEl.play();
      setPlayingTrackId(track.id);
    } catch (err) {
      setStatusMessage({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to stream audio preview.',
      });
    }
  };

  const handleDelete = async (track: MusicTrackRecord) => {
    setBusyDeleteId(track.id);
    setStatusMessage(null);
    try {
      if (playingTrackId === track.id && audioRef.current) {
        audioRef.current.pause();
        setPlayingTrackId(null);
      }
      await deleteMusicTrack(track);
    } catch (err) {
      setStatusMessage({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to delete track.',
      });
    } finally {
      setBusyDeleteId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
          Music Library
        </h2>
        <p className="text-sm text-slate-400">
          Upload licensed royalty-free tracks for FFmpeg sidechain speech ducking and smooth fade-in/out in the Clip Editor.
        </p>
      </div>

      <audio ref={audioRef} onEnded={() => setPlayingTrackId(null)} className="hidden" />

      {statusMessage && (
        <div
          className={`p-3.5 rounded-md border text-xs ${
            statusMessage.tone === 'success'
              ? 'bg-emerald-950/35 border-emerald-500/30 text-emerald-300'
              : 'bg-red-950/40 border-red-500/30 text-red-300'
          }`}
        >
          {statusMessage.text}
        </div>
      )}

      {/* Upload Form */}
      <form
        onSubmit={(e) => void handleUpload(e)}
        className="bg-[#12151B] border border-white/[0.08] rounded-lg p-6 space-y-4"
      >
        <h3 className="text-sm font-semibold text-white">Add Royalty-Free Track</h3>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          <div className="space-y-1.5">
            <label htmlFor="music-file" className="block text-xs font-medium text-slate-300">
              Audio File (.mp3, .wav, .m4a, .aac, .ogg)
            </label>
            <input
              id="music-file"
              type="file"
              accept=".mp3,.wav,.m4a,.aac,.ogg,audio/*"
              onChange={handleFileChange}
              className="w-full text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-xs file:font-medium file:bg-white/[0.08] file:text-white hover:file:bg-white/[0.14]"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="music-title" className="block text-xs font-medium text-slate-300">
              Track Title
            </label>
            <input
              id="music-title"
              type="text"
              maxLength={120}
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g., Night Drive Pulse"
              className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="music-artist" className="block text-xs font-medium text-slate-300">
              Artist / Composer
            </label>
            <input
              id="music-artist"
              type="text"
              maxLength={120}
              required
              value={artist}
              onChange={(e) => setArtist(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="music-mood" className="block text-xs font-medium text-slate-300">
              Mood
            </label>
            <select
              id="music-mood"
              value={mood}
              onChange={(e) => setMood(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
            >
              {MOOD_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="music-bpm" className="block text-xs font-medium text-slate-300">
              BPM (30–300)
            </label>
            <input
              id="music-bpm"
              type="number"
              min={30}
              max={300}
              value={bpm}
              onChange={(e) => setBpm(Number(e.target.value))}
              className="w-full px-3 py-2 text-xs font-mono-tabular bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="music-license" className="block text-xs font-medium text-slate-300">
              License Attribution
            </label>
            <input
              id="music-license"
              type="text"
              maxLength={100}
              required
              value={licenseType}
              onChange={(e) => setLicenseType(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-[#0B0D10] border border-white/[0.1] rounded-md text-white focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        <div className="flex justify-end pt-1">
          <button
            type="submit"
            disabled={uploading || !selectedFile}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>{uploading ? 'Uploading & Probing...' : 'Upload Track'}</span>
          </button>
        </div>
      </form>

      {/* Tracks List */}
      {musicTracks.length === 0 ? (
        <div className="bg-[#12151B] border border-white/[0.08] rounded-lg p-12 text-center space-y-2">
          <Music className="w-8 h-8 text-slate-500 mx-auto" />
          <p className="text-sm font-medium text-white">No background music tracks uploaded yet</p>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Upload your own royalty-free audio files above to mix them beneath speech in the Clip Editor with automatic sidechain ducking.
          </p>
        </div>
      ) : (
        <div className="bg-[#12151B] border border-white/[0.08] rounded-lg divide-y divide-white/[0.07]">
          {musicTracks.map((track) => {
            const isPlaying = playingTrackId === track.id;
            return (
              <div
                key={track.id}
                className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="flex items-center gap-3.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => void handleTogglePlay(track)}
                    aria-label={isPlaying ? `Pause ${track.title}` : `Play ${track.title}`}
                    className="w-9 h-9 rounded-md bg-white/[0.06] hover:bg-blue-600 text-white flex items-center justify-center shrink-0 transition-colors"
                  >
                    {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                  </button>
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white truncate">{track.title}</p>
                    <p className="text-xs text-slate-400 flex items-center gap-2 flex-wrap">
                      <span>{track.artist}</span>
                      <span aria-hidden="true">·</span>
                      <span>{track.mood}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">{track.bpm} BPM</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">{formatDuration(track.duration)}</span>
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-between sm:justify-end gap-4 text-xs text-slate-400 shrink-0">
                  <div className="text-right hidden md:block">
                    <p className="text-slate-300">{track.licenseType}</p>
                    <p className="text-[11px] text-slate-500">
                      Added {formatTimestamp(track.createdAt, tz)}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busyDeleteId === track.id}
                    onClick={() => void handleDelete(track)}
                    aria-label={`Delete ${track.title}`}
                    className="p-2 text-slate-400 hover:text-red-400 disabled:opacity-50 transition-colors"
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
