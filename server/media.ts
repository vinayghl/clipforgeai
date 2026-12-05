import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import { promisify } from 'node:util';
import { ffmpegSemaphore, getFfmpegThreads } from './resourceLimiter.ts';

const execFileAsync = promisify(execFile);

export interface VideoProbeMetadata {
  duration: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  hasAudio: boolean;
  hasEmbeddedSubtitles?: boolean;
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
  const subtitleStream = data.streams?.find((s) => s.codec_type === 'subtitle');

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
    hasEmbeddedSubtitles: Boolean(subtitleStream),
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
  const threads = String(getFfmpegThreads());
  await ffmpegSemaphore.run(() =>
    execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-threads',
        threads,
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
    )
  );
}

export async function extractSampleFramesForCaptionCheck(
  videoPath: string,
  outputDir: string,
  durationSeconds: number
): Promise<string[]> {
  const safeDur = Math.max(2, Number(durationSeconds) || 0);
  const ratios = safeDur >= 12 ? [0.22, 0.5, 0.78] : [0.3, 0.7];
  const threads = String(getFfmpegThreads());
  const extracted: string[] = [];

  for (let i = 0; i < ratios.length; i += 1) {
    const seekSec = Math.max(0.2, Math.min(safeDur - 0.5, Math.round(safeDur * ratios[i] * 10) / 10));
    const outPath = `${outputDir}/caption_check_${i}.jpg`;
    try {
      await ffmpegSemaphore.run(() =>
        execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-threads',
            threads,
            '-ss',
            String(seekSec),
            '-i',
            videoPath,
            '-vframes',
            '1',
            '-vf',
            'scale=540:-2',
            '-q:v',
            '5',
            outPath,
          ],
          { timeout: 25000 }
        )
      );
      extracted.push(outPath);
    } catch {
      // Skip individual frame extraction errors cleanly
    }
  }

  return extracted;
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
  const threads = String(getFfmpegThreads());
  let offset = 0;
  let index = 0;

  while (offset < effectiveDuration) {
    const len = Math.min(chunkDurationSeconds, effectiveDuration - offset);
    const chunkPath = `${outputDir}/chunk_${String(index).padStart(3, '0')}.mp3`;
    await ffmpegSemaphore.run(() =>
      execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-threads',
          threads,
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
      )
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

export async function extractAudioSegmentForClip(
  videoPath: string,
  outputMp3Path: string,
  startTime: number,
  durationSeconds: number
): Promise<AudioChunkInfo> {
  const safeStart = Math.max(0, Number(startTime) || 0);
  const safeDur = Math.max(1, Number(durationSeconds) || 1);
  const threads = String(getFfmpegThreads());

  await ffmpegSemaphore.run(() =>
    execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-threads',
        threads,
        '-ss',
        String(safeStart),
        '-t',
        String(safeDur),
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
        outputMp3Path,
      ],
      { timeout: 60000 }
    )
  );

  return {
    filePath: outputMp3Path,
    offsetSeconds: safeStart,
    durationSeconds: safeDur,
  };
}

export interface MediaBoundaryMarkers {
  silenceEnds: number[];
  sceneChanges: number[];
}

export async function detectMediaBoundaryMarkers(
  videoPath: string,
  maxAnalysisSeconds = 3600
): Promise<MediaBoundaryMarkers> {
  const silenceEnds: number[] = [];
  const sceneChanges: number[] = [];
  const threads = String(getFfmpegThreads());

  try {
    const { stderr } = await ffmpegSemaphore.run(() =>
      execFileAsync(
        'ffmpeg',
        [
          '-threads',
          threads,
          '-t',
          String(maxAnalysisSeconds),
          '-i',
          videoPath,
          '-af',
          'silencedetect=noise=-32dB:d=0.6',
          '-vf',
          "fps=2,scale=320:-2,select='gt(scene,0.35)',showinfo",
          '-f',
          'null',
          '-',
        ],
        { timeout: 150000, maxBuffer: 8 * 1024 * 1024 }
      )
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

function buildHighlightedAssPhrase(phrase: string, durationSec: number, preset: SubtitlePreset): string {
  const words = phrase.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';

  const totalCs = Math.max(25, Math.round(durationSec * 100));
  const totalChars = words.reduce((sum, w) => sum + Math.max(2, w.length), 0);
  const emphasisColor = preset === 'minimal' ? '&H0060A5FA&' : '&H0000E5FF&';
  const baseColor = '&H00FFFFFF&';

  let usedCs = 0;
  return words
    .map((word, idx) => {
      const share =
        idx === words.length - 1
          ? Math.max(8, totalCs - usedCs)
          : Math.max(8, Math.round((Math.max(2, word.length) / totalChars) * totalCs));
      usedCs += share;

      const cleanAlpha = word.replace(/[^a-zA-Z0-9]/g, '');
      const isImportant =
        cleanAlpha.length >= 6 ||
        /[0-9%$?!]/.test(word) ||
        /^(never|always|secret|best|worst|stop|wait|why|how|must|first|million|free|real)$/i.test(cleanAlpha);

      const escaped = escapeAssText(word);
      if (isImportant) {
        return `{\\kf${share}\\c${emphasisColor}\\b1}${escaped}{\\c${baseColor}\\b0}`;
      }
      return `{\\kf${share}}${escaped}`;
    })
    .join(' ');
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
        ? 'Style: Default,DejaVu Sans,46,&H0060A5FA,&H00F8FAFC,&H00000000,&H990B0D10,0,0,0,0,100,100,0,0,3,14,0,2,80,80,220,1'
        : 'Style: Default,DejaVu Sans,58,&H0000E5FF,&H00FFFFFF,&H000B0D10,&H80000000,1,0,0,0,100,100,0,0,1,3,2,2,70,70,270,1';

  const events: string[] = [];
  for (const cue of cues) {
    const start = Math.max(0, cue.startTime);
    const end = Math.max(start + 0.5, cue.endTime);
    const phrases = splitCaptionPhrase(cue.text);
    const step = (end - start) / phrases.length;

    phrases.forEach((phrase, idx) => {
      const pStart = start + idx * step;
      const pEnd = Math.max(pStart + 0.35, idx === phrases.length - 1 ? end : start + (idx + 1) * step);
      const formattedText = buildHighlightedAssPhrase(phrase, pEnd - pStart, preset);
      events.push(
        `Dialogue: 0,${formatAssTimestamp(pStart)},${formatAssTimestamp(pEnd)},Default,,0,0,0,,${formattedText}`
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

export interface SmartFramingPlan {
  framingMode: VerticalFramingMode;
  cropXNormalized: number;
}

export function isLandscapeWidescreen(width: number, height: number): boolean {
  if (!width || !height || width <= 0 || height <= 0) return false;
  return width / height >= 1.35;
}

export async function analyzeVideoFraming(
  videoPath: string,
  width: number,
  height: number,
  startTime: number,
  duration: number
): Promise<SmartFramingPlan> {
  if (!width || !height || width <= height) {
    return { framingMode: 'crop_center', cropXNormalized: 0.5 };
  }

  // Keep 16:9 and other widescreen landscape sources un-zoomed inside a blurred 9:16 canvas
  if (isLandscapeWidescreen(width, height)) {
    return { framingMode: 'blur_backdrop', cropXNormalized: 0.5 };
  }

  // Lightweight 6-frame cropdetect scan inside semaphore to locate active non-letterboxed region
  const threads = String(getFfmpegThreads());
  try {
    const sampleDur = Math.min(6, Math.max(2, duration));
    const { stderr } = await ffmpegSemaphore.run(() =>
      execFileAsync(
        'ffmpeg',
        [
          '-threads',
          threads,
          '-ss',
          String(Math.max(0, startTime)),
          '-t',
          String(sampleDur),
          '-i',
          videoPath,
          '-frames:v',
          '6',
          '-vf',
          'fps=1,cropdetect=24:16:0',
          '-f',
          'null',
          '-',
        ],
        { timeout: 25000, maxBuffer: 2 * 1024 * 1024 }
      )
    );

    const matches = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
    if (matches.length > 0) {
      const last = matches[matches.length - 1];
      const cw = Number(last[1]);
      const cx = Number(last[3]);
      if (Number.isFinite(cw) && Number.isFinite(cx) && cw > 0 && cw < width * 0.96) {
        const centerX = (cx + cw / 2) / width;
        const clamped = Math.min(0.8, Math.max(0.2, centerX));
        return { framingMode: 'crop_center', cropXNormalized: clamped };
      }
    }
  } catch {
    // Fallback cleanly to centered 9:16 crop
  }

  return { framingMode: 'crop_center', cropXNormalized: 0.5 };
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
  cropXNormalized?: number;
  enableNoiseReduction?: boolean;
  subtitleAssPath?: string | null;
  musicTrackPath?: string | null;
  musicVolume?: number;
}): Promise<void> {
  const start = Math.max(0, Number(options.startTime) || 0);
  const duration = Math.max(1, Number(options.duration) || 30);
  const framingMode = options.framingMode ?? 'crop_center';
  const cropRatio = Math.min(0.85, Math.max(0.15, Number(options.cropXNormalized ?? 0.5)));
  const hasMusic = Boolean(options.musicTrackPath);
  const musicVol = Math.min(0.8, Math.max(0.02, Number(options.musicVolume ?? 0.18)));
  const noiseReduce = options.enableNoiseReduction !== false;
  const threads = String(getFfmpegThreads());

  const args: string[] = [
    '-y',
    '-threads',
    threads,
    '-ss',
    String(start),
    '-t',
    String(duration),
    '-i',
    options.sourceVideoPath,
  ];
  if (options.musicTrackPath) {
    args.push('-stream_loop', '-1', '-t', String(duration), '-i', options.musicTrackPath);
  }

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
      `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920:(iw-1080)*${cropRatio.toFixed(3)}:(ih-1920)/2,setsar=1[v_framed]`
    );
  }

  if (options.subtitleAssPath) {
    filterParts.push(`[v_framed]ass='${escapeFilterPath(options.subtitleAssPath)}'[v_out]`);
  } else {
    filterParts.push('[v_framed]null[v_out]');
  }

  const fadeOutStart = Math.max(0.2, duration - 1.0).toFixed(2);
  const voiceCleanFilter = noiseReduce ? 'highpass=f=80,afftdn=nf=-22,' : '';
  let audioMapTarget: string | null = null;

  if (options.hasAudio && hasMusic) {
    filterParts.push(
      `[0:a]aresample=48000:async=1,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,${voiceCleanFilter}asplit=2[voice_main][voice_sc]`,
      `[1:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${musicVol.toFixed(2)},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart}:d=0.9[bgm_faded]`,
      '[bgm_faded][voice_sc]sidechaincompress=threshold=0.025:ratio=6:attack=25:release=350[bgm_ducked]',
      '[voice_main][bgm_ducked]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11[a_out]'
    );
    audioMapTarget = '[a_out]';
  } else if (options.hasAudio) {
    filterParts.push(
      `[0:a]aresample=48000:async=1,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,${voiceCleanFilter}loudnorm=I=-14:TP=-1.5:LRA=11[a_out]`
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
    '-vsync',
    'cfr',
    '-max_muxing_queue_size',
    '1024',
    '-shortest',
    '-movflags',
    '+faststart',
    options.outputClipPath
  );

  try {
    await ffmpegSemaphore.run(() =>
      execFileAsync('ffmpeg', args, { timeout: 240000, maxBuffer: 8 * 1024 * 1024 })
    );
  } catch (err) {
    await fsp.rm(options.outputClipPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function validateRenderedClipFile(clipPath: string): Promise<VideoProbeMetadata> {
  const stat = await fsp.stat(clipPath);
  if (stat.size < 10240) {
    throw new Error('Rendered clip file failed validation (file too small).');
  }
  const probe = await probeVideoFile(clipPath);
  if (probe.width !== 1080 || probe.height !== 1920) {
    throw new Error(`Rendered clip dimensions invalid (${probe.width}x${probe.height}, expected 1080x1920).`);
  }
  if (probe.duration < 2) {
    throw new Error('Rendered clip duration is too short for Shorts publishing.');
  }
  return probe;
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
