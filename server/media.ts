import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface VideoProbeMetadata {
  duration: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  hasAudio: boolean;
}

export type SubtitlePreset = 'clean' | 'creator' | 'minimal';
export type VerticalFramingMode = 'crop_center' | 'blur_backdrop';

export interface SubtitleCue {
  startTime: number;
  endTime: number;
  text: string;
}

interface FFprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
}

interface FFprobeOutput {
  format?: {
    duration?: string;
  };
  streams?: FFprobeStream[];
}

function parseFrameRate(rateStr?: string): number {
  if (!rateStr) return 0;
  const parts = rateStr.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const parsed = Number(rateStr);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
}

export async function checkFfmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function probeVideoFile(filePath: string): Promise<VideoProbeMetadata> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 30000, maxBuffer: 5 * 1024 * 1024 }
  );

  const data = JSON.parse(stdout) as FFprobeOutput;
  const videoStream = data.streams?.find((s) => s.codec_type === 'video');
  const audioStream = data.streams?.find((s) => s.codec_type === 'audio');

  if (!videoStream) {
    throw new Error('No valid video stream detected in uploaded file.');
  }

  const durationRaw = Number(data.format?.duration ?? 0);
  const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? Math.round(durationRaw * 10) / 10 : 0;

  return {
    duration,
    width: Number(videoStream.width ?? 0),
    height: Number(videoStream.height ?? 0),
    fps: parseFrameRate(videoStream.avg_frame_rate || videoStream.r_frame_rate),
    codec: videoStream.codec_name || 'unknown',
    hasAudio: Boolean(audioStream),
  };
}

export async function probeAudioFile(filePath: string): Promise<{ duration: number; codec: string }> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 20000, maxBuffer: 2 * 1024 * 1024 }
  );
  const data = JSON.parse(stdout) as FFprobeOutput;
  const audioStream = data.streams?.find((s) => s.codec_type === 'audio');
  if (!audioStream) {
    throw new Error('No valid audio stream found in uploaded music track.');
  }
  const durationRaw = Number(data.format?.duration ?? 0);
  return {
    duration: Number.isFinite(durationRaw) && durationRaw > 0 ? Math.round(durationRaw * 10) / 10 : 1,
    codec: audioStream.codec_name || 'mp3',
  };
}

export async function extractPreviewThumbnail(
  videoPath: string,
  outputJpgPath: string,
  durationSeconds: number
): Promise<void> {
  const seekSec = durationSeconds > 3 ? Math.min(2, Math.floor(durationSeconds * 0.15)) : 0;
  await extractFrameAtTimestamp(videoPath, outputJpgPath, seekSec);
}

export async function extractFrameAtTimestamp(
  videoPath: string,
  outputJpgPath: string,
  timestampSeconds: number
): Promise<void> {
  const seekSec = Math.max(0, Number(timestampSeconds) || 0);
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-ss',
      String(seekSec),
      '-i',
      videoPath,
      '-vframes',
      '1',
      '-vf',
      'scale=720:-2',
      '-q:v',
      '2',
      outputJpgPath,
    ],
    { timeout: 30000 }
  );
}

export interface AudioChunkInfo {
  filePath: string;
  offsetSeconds: number;
  durationSeconds: number;
}

export async function extractAudioChunksForTranscription(
  videoPath: string,
  outputDir: string,
  totalDuration: number,
  chunkDurationSeconds = 480
): Promise<AudioChunkInfo[]> {
  const effectiveDuration = Math.max(1, totalDuration);
  const chunks: AudioChunkInfo[] = [];
  let offset = 0;
  let index = 0;

  while (offset < effectiveDuration) {
    const len = Math.min(chunkDurationSeconds, effectiveDuration - offset);
    const chunkPath = `${outputDir}/chunk_${String(index).padStart(3, '0')}.mp3`;
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-ss',
        String(offset),
        '-t',
        String(len),
        '-i',
        videoPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        '48k',
        '-f',
        'mp3',
        chunkPath,
      ],
      { timeout: 120000 }
    );
    chunks.push({
      filePath: chunkPath,
      offsetSeconds: offset,
      durationSeconds: len,
    });
    offset += chunkDurationSeconds;
    index += 1;
    if (totalDuration <= 0) break;
  }

  return chunks;
}

export interface MediaBoundaryMarkers {
  silenceEnds: number[];
  sceneChanges: number[];
}

export async function detectMediaBoundaryMarkers(
  videoPath: string,
  maxAnalysisSeconds = 1800
): Promise<MediaBoundaryMarkers> {
  const silenceEnds: number[] = [];
  const sceneChanges: number[] = [];

  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      [
        '-t',
        String(maxAnalysisSeconds),
        '-i',
        videoPath,
        '-af',
        'silencedetect=noise=-32dB:d=0.6',
        '-vf',
        "select='gt(scene,0.35)',showinfo",
        '-f',
        'null',
        '-',
      ],
      { timeout: 60000, maxBuffer: 8 * 1024 * 1024 }
    );

    const silenceRegex = /silence_end:\s*([0-9.]+)/g;
    let m: RegExpExecArray | null;
    while ((m = silenceRegex.exec(stderr)) !== null && silenceEnds.length < 150) {
      const val = Number(m[1]);
      if (Number.isFinite(val)) silenceEnds.push(Math.round(val * 10) / 10);
    }

    const ptsRegex = /pts_time:([0-9.]+)/g;
    while ((m = ptsRegex.exec(stderr)) !== null && sceneChanges.length < 150) {
      const val = Number(m[1]);
      if (Number.isFinite(val)) sceneChanges.push(Math.round(val * 10) / 10);
    }
  } catch (err) {
    console.warn('Boundary marker detection skipped:', err instanceof Error ? err.message : err);
  }

  return { silenceEnds, sceneChanges };
}

function formatAssTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.floor((safe - Math.floor(safe)) * 100);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${hrs}:${pad2(mins)}:${pad2(secs)}.${pad2(cs)}`;
}

function splitCaptionPhrase(text: string): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= 5) return [words.join(' ')];
  const groups: string[] = [];
  for (let i = 0; i < words.length; i += 5) {
    groups.push(words.slice(i, i + 5).join(' '));
  }
  return groups;
}

function escapeAssText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\r?\n/g, ' ');
}

export async function generateAssSubtitleFile(
  outputAssPath: string,
  cues: SubtitleCue[],
  preset: SubtitlePreset
): Promise<void> {
  const styleLine =
    preset === 'creator'
      ? 'Style: Default,DejaVu Sans,68,&H0000E5FF,&H00FFFFFF,&H00080A0D,&H80000000,1,0,0,0,100,100,0,0,1,4,2,2,70,70,320,1'
      : preset === 'minimal'
        ? 'Style: Default,DejaVu Sans,46,&H00F8FAFC,&H00F8FAFC,&H00000000,&H990B0D10,0,0,0,0,100,100,0,0,3,14,0,2,80,80,220,1'
        : 'Style: Default,DejaVu Sans,58,&H00FFFFFF,&H00FFFFFF,&H000B0D10,&H80000000,1,0,0,0,100,100,0,0,1,3,2,2,70,70,270,1';

  const events: string[] = [];
  for (const cue of cues) {
    const start = Math.max(0, cue.startTime);
    const end = Math.max(start + 0.5, cue.endTime);
    const phrases = splitCaptionPhrase(cue.text);
    const step = (end - start) / phrases.length;

    phrases.forEach((phrase, idx) => {
      const pStart = start + idx * step;
      const pEnd = Math.max(pStart + 0.35, idx === phrases.length - 1 ? end : start + (idx + 1) * step);
      events.push(
        `Dialogue: 0,${formatAssTimestamp(pStart)},${formatAssTimestamp(pEnd)},Default,,0,0,0,,${escapeAssText(phrase)}`
      );
    });
  }

  const assDoc = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    styleLine,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');

  await fsp.writeFile(outputAssPath, assDoc, 'utf8');
}

function escapeFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

export async function renderVerticalClipWithEffects(options: {
  sourceVideoPath: string;
  outputClipPath: string;
  startTime: number;
  duration: number;
  hasAudio: boolean;
  framingMode?: VerticalFramingMode;
  subtitleAssPath?: string | null;
  musicTrackPath?: string | null;
  musicVolume?: number;
}): Promise<void> {
  const start = Math.max(0, Number(options.startTime) || 0);
  const duration = Math.max(1, Number(options.duration) || 30);
  const framingMode = options.framingMode ?? 'crop_center';
  const hasMusic = Boolean(options.musicTrackPath);
  const musicVol = Math.min(0.8, Math.max(0.02, Number(options.musicVolume ?? 0.2)));

  const args: string[] = ['-y', '-ss', String(start), '-t', String(duration), '-i', options.sourceVideoPath];
  if (options.musicTrackPath) {
    args.push('-stream_loop', '-1', '-t', String(duration), '-i', options.musicTrackPath);
  }

  // Video filter graph -> true 1080x1920 9:16 output (+ optional burned-in ASS captions)
  const filterParts: string[] = [];
  if (framingMode === 'blur_backdrop') {
    filterParts.push(
      '[0:v]split=2[bg][fg]',
      '[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=28[bg_blur]',
      '[fg]scale=1080:-2:force_original_aspect_ratio=decrease[fg_scaled]',
      '[bg_blur][fg_scaled]overlay=(W-w)/2:(H-h)/2,setsar=1[v_framed]'
    );
  } else {
    filterParts.push(
      '[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1[v_framed]'
    );
  }

  if (options.subtitleAssPath) {
    filterParts.push(`[v_framed]ass='${escapeFilterPath(options.subtitleAssPath)}'[v_out]`);
  } else {
    filterParts.push('[v_framed]null[v_out]');
  }

  // Audio filter graph -> speech loudnorm + optional ducked background music with fade-in/out
  const fadeOutStart = Math.max(0.2, duration - 1.0).toFixed(2);
  let audioMapTarget: string | null = null;

  if (options.hasAudio && hasMusic) {
    filterParts.push(
      '[0:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asplit=2[voice_main][voice_sc]',
      `[1:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${musicVol.toFixed(2)},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart}:d=0.9[bgm_faded]`,
      '[bgm_faded][voice_sc]sidechaincompress=threshold=0.025:ratio=6:attack=25:release=350[bgm_ducked]',
      '[voice_main][bgm_ducked]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11[a_out]'
    );
    audioMapTarget = '[a_out]';
  } else if (options.hasAudio) {
    filterParts.push(
      '[0:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,loudnorm=I=-14:TP=-1.5:LRA=11[a_out]'
    );
    audioMapTarget = '[a_out]';
  } else if (hasMusic) {
    filterParts.push(
      `[1:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${musicVol.toFixed(2)},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart}:d=0.9[a_out]`
    );
    audioMapTarget = '[a_out]';
  }

  args.push('-filter_complex', filterParts.join(';'), '-map', '[v_out]');
  if (audioMapTarget) {
    args.push('-map', audioMapTarget, '-c:a', 'aac', '-b:a', '128k');
  } else {
    args.push('-an');
  }

  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '22',
    '-pix_fmt',
    'yuv420p',
    '-r',
    '30',
    '-movflags',
    '+faststart',
    options.outputClipPath
  );

  await execFileAsync('ffmpeg', args, { timeout: 240000, maxBuffer: 8 * 1024 * 1024 });
}

export async function cutHighlightClip(
  sourceVideoPath: string,
  outputClipPath: string,
  startTime: number,
  duration: number,
  hasAudio: boolean
): Promise<void> {
  await renderVerticalClipWithEffects({
    sourceVideoPath,
    outputClipPath,
    startTime,
    duration,
    hasAudio,
    framingMode: 'crop_center',
  });
}

