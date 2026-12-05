import fsp from 'node:fs/promises';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { AudioChunkInfo, MediaBoundaryMarkers } from './media.ts';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in server secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export interface TranscriptSegment {
  startTime: number;
  endTime: number;
  text: string;
}

export interface DetectedHighlight {
  startTime: number;
  endTime: number;
  duration: number;
  title: string;
  description: string;
  highlightScore: number;
  reason: string;
}

function assertGeminiKey(): void {
  if (!process.env.GEMINI_API_KEY?.trim()) {
    throw new Error('GEMINI_API_KEY is not configured in server secrets.');
  }
}

function parseRawGeminiErrorPayload(raw: string): { code?: number; status?: string; message?: string } | null {
  const trimmed = raw.trim();
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart === -1) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart)) as {
      error?: { code?: number; status?: string; message?: string };
      code?: number;
      status?: string;
      message?: string;
    };
    const inner = parsed.error || parsed;
    if (inner && (inner.message || inner.code || inner.status)) {
      return inner;
    }
  } catch {
    return null;
  }
  return null;
}

function extractErrorStatus(err: unknown): { code?: number; status?: string; rawMessage: string } {
  const rawMessage = err instanceof Error ? err.message : String(err || 'Gemini AI request failed.');
  const obj = typeof err === 'object' && err !== null ? (err as { status?: unknown; code?: unknown }) : null;
  const directCode =
    typeof obj?.status === 'number'
      ? obj.status
      : typeof obj?.code === 'number'
        ? obj.code
        : undefined;
  const payload = parseRawGeminiErrorPayload(rawMessage);
  return {
    code: payload?.code ?? directCode,
    status: (payload?.status || (typeof obj?.status === 'string' ? obj.status : '')).toUpperCase(),
    rawMessage: payload?.message || rawMessage,
  };
}

export function extractReadableGeminiError(err: unknown): string {
  const { code, status, rawMessage: detail } = extractErrorStatus(err);

  if (
    code === 503 ||
    status === 'UNAVAILABLE' ||
    /503|high demand|overloaded|temporarily unavailable/i.test(detail)
  ) {
    return 'Gemini AI is temporarily experiencing high demand (503). Automatic retries were attempted; please try again in a few moments.';
  }

  if (code === 429 || status === 'RESOURCE_EXHAUSTED' || /429|quota|rate limit/i.test(detail)) {
    return 'Gemini AI rate limit reached (429). Please wait a few seconds and try again.';
  }

  if (code === 403 || code === 401 || status === 'PERMISSION_DENIED' || /API_KEY_INVALID|permission/i.test(detail)) {
    return 'Gemini API key permission error. Please verify GEMINI_API_KEY in server environment variables.';
  }

  return detail.length > 260 ? `${detail.slice(0, 257)}...` : detail;
}

function isTransientGeminiError(err: unknown): boolean {
  const { code, status, rawMessage } = extractErrorStatus(err);
  const combined = `${code ?? ''} ${status} ${rawMessage}`;
  return /503|502|504|500|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|temporarily unavailable|ECONNRESET|ETIMEDOUT|fetch failed/i.test(
    combined
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJsonResponseText<T>(rawText: string | undefined, fallback: T): T {
  const cleaned = (rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return fallback;
  return JSON.parse(cleaned) as T;
}

async function withGeminiRetry<T>(
  operationLabel: string,
  fn: () => Promise<T>,
  maxAttempts = 2
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isTransientGeminiError(err) || attempt === maxAttempts) {
        break;
      }
      const jitter = Math.floor(Math.random() * 350);
      const delayMs = 900 * Math.pow(2, attempt - 1) + jitter;
      console.info(
        `Gemini transient spike in ${operationLabel} (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms.`
      );
      await sleep(delayMs);
    }
  }
  throw lastError;
}

async function generateContentWithFallback<T>(
  operationLabel: string,
  models: string[],
  runner: (model: string) => Promise<T>
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < models.length; i += 1) {
    const model = models[i];
    const isLastModel = i === models.length - 1;
    const attempts = isLastModel ? 3 : 2;
    try {
      return await withGeminiRetry(`${operationLabel}[${model}]`, () => runner(model), attempts);
    } catch (err) {
      lastError = err;
      if (!isTransientGeminiError(err) || isLastModel) {
        throw new Error(extractReadableGeminiError(err));
      }
      console.info(`Switching ${operationLabel} from ${model} to fallback model ${models[i + 1]}.`);
    }
  }
  throw new Error(extractReadableGeminiError(lastError));
}

function appendNormalizedSegments(
  parsed: Array<Partial<TranscriptSegment>>,
  chunk: AudioChunkInfo,
  target: TranscriptSegment[]
): number {
  let added = 0;
  for (const seg of parsed) {
    const s = Math.max(0, Math.min(chunk.durationSeconds, Number(seg.startTime) || 0));
    const e = Math.max(s + 0.5, Math.min(chunk.durationSeconds, Number(seg.endTime) || s + 5));
    const text = String(seg.text || '').trim();
    if (text && !/^\[NO_SPEECH\]$/i.test(text)) {
      target.push({
        startTime: Math.round((chunk.offsetSeconds + s) * 10) / 10,
        endTime: Math.round((chunk.offsetSeconds + e) * 10) / 10,
        text,
      });
      added += 1;
    }
  }
  return added;
}

export async function transcribeAudioChunks(chunks: AudioChunkInfo[]): Promise<TranscriptSegment[]> {
  assertGeminiKey();
  const ai = getGeminiClient();
  const allSegments: TranscriptSegment[] = [];

  for (const chunk of chunks) {
    const audioBytes = await fsp.readFile(chunk.filePath);
    const base64Audio = audioBytes.toString('base64');

    // Optimized single-pass timestamped transcription (halves base64 audio upload & API cost)
    let singlePassParsed: Array<Partial<TranscriptSegment>> | null = null;
    try {
      const singleResp = await generateContentWithFallback(
        'transcribeTimestampedSinglePass',
        ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
        (model) =>
          ai.models.generateContent({
            model,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/mp3',
                    data: base64Audio,
                  },
                },
                {
                  text:
                    `Transcribe all spoken speech verbatim and break it into sequential 5-15 second timestamped segments ` +
                    `from 0.0 to ${chunk.durationSeconds.toFixed(1)} seconds. ` +
                    `If there is NO spoken speech in the audio, return an empty JSON array [].`,
                },
              ],
            },
            config: {
              ...(model === 'gemini-4-hydrogen'
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : {}),
              systemInstruction:
                'Transcribe speech accurately and align each complete phrase to sequential timestamps. Return JSON array only.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    startTime: { type: Type.NUMBER, description: 'Start time in seconds within chunk' },
                    endTime: { type: Type.NUMBER, description: 'End time in seconds within chunk' },
                    text: { type: Type.STRING, description: 'Verbatim spoken text in this segment' },
                  },
                  required: ['startTime', 'endTime', 'text'],
                },
              },
            },
          })
      );

      const candidate = parseJsonResponseText<unknown>(singleResp.text, []);
      if (Array.isArray(candidate)) {
        singlePassParsed = candidate as Array<Partial<TranscriptSegment>>;
      }
    } catch (singleErr) {
      const { code, status } = extractErrorStatus(singleErr);
      if (code === 401 || code === 403 || status === 'PERMISSION_DENIED') {
        throw singleErr;
      }
      singlePassParsed = null;
    }

    if (singlePassParsed && singlePassParsed.length > 0) {
      const added = appendNormalizedSegments(singlePassParsed, chunk, allSegments);
      if (added > 0) {
        continue;
      }
    }

    // Fallback 2-step path only if single-pass returned empty/invalid output
    const transcribeResp = await generateContentWithFallback(
      'transcribeAudioFallback',
      ['gemini-3.5-transcribe', 'gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
      (model) =>
        ai.models.generateContent({
          model,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/mp3',
                  data: base64Audio,
                },
              },
              {
                text:
                  'Transcribe all spoken words in this audio accurately. ' +
                  'If there is no speech, reply with "[NO_SPEECH]".',
              },
            ],
          },
        })
    );

    const rawTranscript = (transcribeResp.text || '').trim();
    if (!rawTranscript || rawTranscript === '[NO_SPEECH]') {
      continue;
    }

    const alignResp = await generateContentWithFallback(
      'alignTranscriptFallback',
      ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
      (model) =>
        ai.models.generateContent({
          model,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/mp3',
                  data: base64Audio,
                },
              },
              {
                text:
                  `Align this transcript to relative timestamps between 0 and ${chunk.durationSeconds.toFixed(1)} seconds.\n\n` +
                  `Transcript:\n${rawTranscript}`,
              },
            ],
          },
          config: {
            ...(model === 'gemini-4-hydrogen'
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            systemInstruction:
              'Break the spoken transcript into sequential timestamped segments (5 to 15 seconds each) ' +
              'covering complete phrases. Return JSON array only.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  startTime: { type: Type.NUMBER, description: 'Start time in seconds within chunk' },
                  endTime: { type: Type.NUMBER, description: 'End time in seconds within chunk' },
                  text: { type: Type.STRING, description: 'Spoken text in this segment' },
                },
                required: ['startTime', 'endTime', 'text'],
              },
            },
          },
        })
    );

    const parsed = parseJsonResponseText<TranscriptSegment[]>(alignResp.text, []);
    appendNormalizedSegments(parsed, chunk, allSegments);
  }

  return allSegments;
}

export async function detectHighlightsFromTranscript(input: {
  segments: TranscriptSegment[];
  videoDuration: number;
  markers: MediaBoundaryMarkers;
  maxClips?: number;
  minDuration?: number;
  maxDuration?: number;
  minQualityScore?: number;
}): Promise<DetectedHighlight[]> {
  assertGeminiKey();
  const ai = getGeminiClient();

  const { segments, videoDuration, markers } = input;
  const maxClips = Math.min(12, Math.max(1, input.maxClips ?? 6));
  const requestedMin = Math.min(55, Math.max(15, Number(input.minDuration ?? 30)));
  const requestedMax = Math.min(60, Math.max(requestedMin + 5, Number(input.maxDuration ?? 60)));
  const minQualityScore = Math.min(100, Math.max(1, Number(input.minQualityScore ?? 60)));

  const isShortSource = videoDuration < requestedMin;
  const minDur = isShortSource ? Math.max(5, Math.floor(videoDuration * 0.6)) : requestedMin;
  const maxDur = isShortSource ? Math.max(minDur + 1, Math.floor(videoDuration)) : requestedMax;

  if (segments.length === 0) {
    throw new Error(
      'No intelligible speech was detected in the video audio track. Highlight detection requires spoken dialogue.'
    );
  }

  const formattedTranscript = segments
    .map((s) => `[${s.startTime.toFixed(1)}s - ${s.endTime.toFixed(1)}s] ${s.text}`)
    .join('\n');

  const markerContext =
    `Total video duration: ${videoDuration.toFixed(1)}s.\n` +
    `Detected silence pauses (seconds): ${markers.silenceEnds.slice(0, 40).join(', ') || 'none'}.\n` +
    `Detected visual scene changes (seconds): ${markers.sceneChanges.slice(0, 40).join(', ') || 'none'}.`;

  const response = await generateContentWithFallback(
    'detectHighlights',
    ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    (model) =>
      ai.models.generateContent({
        model,
        contents:
          `${markerContext}\n\n` +
          `Identify up to ${maxClips} standout, self-contained moments distributed across the full timeline of the video for vertical YouTube Shorts.\n` +
          `Each clip MUST be between ${minDur} and ${maxDur} seconds long, start and end on complete sentences, ` +
          `avoid silent gaps or repetitive sections, and deliver a complete insight, story, reaction, or explanation.\n\n` +
          `Timestamped Transcript:\n${formattedTranscript}`,
        config: {
          ...(model === 'gemini-4-hydrogen'
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } }
            : {}),
          systemInstruction:
            'You are a senior short-form video editor. Analyze the timestamped transcript and pacing markers to select ' +
            'the highest-retention non-overlapping moments (funny moments, strong statements, unexpected twists, educational ' +
            'explanations, emotional reactions, or complete storytelling arcs) across the entire video rather than clustering in one spot. ' +
            'Never invent timestamps outside the video duration, and avoid misleading clickbait in titles.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                startTime: { type: Type.NUMBER, description: 'Clip start timestamp in seconds' },
                endTime: { type: Type.NUMBER, description: 'Clip end timestamp in seconds' },
                duration: { type: Type.NUMBER, description: 'Clip duration in seconds' },
                title: { type: Type.STRING, description: 'Engaging, accurate clip title (max 100 chars)' },
                description: { type: Type.STRING, description: 'Short summary of the moment (max 300 chars)' },
                highlightScore: { type: Type.INTEGER, description: 'Engagement score from 1 to 100' },
                reason: {
                  type: Type.STRING,
                  description: 'Why this segment was selected (e.g. storytelling peak, clear educational takeaway)',
                },
              },
              required: [
                'startTime',
                'endTime',
                'duration',
                'title',
                'description',
                'highlightScore',
                'reason',
              ],
            },
          },
        },
      })
  );

  const rawList = parseJsonResponseText<DetectedHighlight[]>(response.text, []);
  const sanitized: DetectedHighlight[] = [];

  for (const item of rawList) {
    let start = Math.max(0, Number(item.startTime) || 0);
    let end = Math.min(videoDuration, Number(item.endTime) || start + minDur);

    if (end <= start) continue;
    let dur = end - start;

    if (!isShortSource) {
      if (dur < minDur) {
        end = Math.min(videoDuration, start + minDur);
        dur = end - start;
        if (dur < minDur) {
          start = Math.max(0, end - minDur);
          dur = end - start;
        }
      } else if (dur > maxDur) {
        end = start + maxDur;
        dur = maxDur;
      }
    }

    if (dur < 4) continue;

    const score = Math.min(100, Math.max(1, Math.round(Number(item.highlightScore) || 75)));
    if (score < minQualityScore) continue;

    const overlaps = sanitized.some((existing) => {
      const overlap = Math.min(existing.endTime, end) - Math.max(existing.startTime, start);
      return overlap > dur * 0.35;
    });
    if (overlaps) continue;

    sanitized.push({
      startTime: Math.round(start * 10) / 10,
      endTime: Math.round(end * 10) / 10,
      duration: Math.round((end - start) * 10) / 10,
      title: String(item.title || 'Highlight Clip').trim().slice(0, 140),
      description: String(item.description || '').trim().slice(0, 900),
      highlightScore: score,
      reason: String(item.reason || 'Strong conversational highlight').trim().slice(0, 480),
    });

    if (sanitized.length >= maxClips) break;
  }

  if (sanitized.length === 0) {
    throw new Error(
      `No highlights met the minimum quality score (${minQualityScore}/100) with valid non-overlapping intervals.`
    );
  }

  return sanitized.sort((a, b) => b.highlightScore - a.highlightScore);
}

export interface GeneratedYouTubeMetadata {
  title: string;
  description: string;
  hashtags: string[];
  keywords: string[];
}

export async function generateYouTubeClipMetadata(input: {
  clipTitle: string;
  clipDescription?: string;
  reason?: string;
  transcriptSnippet?: string;
}): Promise<GeneratedYouTubeMetadata> {
  assertGeminiKey();
  const ai = getGeminiClient();

  const contextLines = [
    `Clip Title Draft: ${input.clipTitle}`,
    input.clipDescription ? `Context: ${input.clipDescription}` : '',
    input.reason ? `Highlight Reason: ${input.reason}` : '',
    input.transcriptSnippet ? `Spoken Transcript: ${input.transcriptSnippet}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const response = await generateContentWithFallback(
    'generateMetadata',
    ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    (model) =>
      ai.models.generateContent({
        model,
        contents:
          `Generate YouTube Shorts publishing metadata for this clip:\n\n${contextLines}\n\n` +
          'Requirements:\n' +
          '- title: engaging, accurate, non-clickbait YouTube Shorts title (max 95 characters).\n' +
          '- description: natural 2-3 sentence summary + relevant context (max 1500 characters).\n' +
          '- hashtags: 4 to 8 relevant hashtags starting with # (including #Shorts).\n' +
          '- keywords: 6 to 12 concise SEO search keywords.',
        config: {
          ...(model === 'gemini-4-hydrogen'
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
          systemInstruction:
            'You are a YouTube growth strategist. Write crisp, authentic, policy-compliant YouTube Shorts metadata without exaggerated clickbait.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              description: { type: Type.STRING },
              hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
              keywords: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ['title', 'description', 'hashtags', 'keywords'],
          },
        },
      })
  );

  const parsed = parseJsonResponseText<Partial<GeneratedYouTubeMetadata>>(response.text, {});
  const hashtags = (Array.isArray(parsed.hashtags) ? parsed.hashtags : ['#Shorts'])
    .map((tag) => {
      const cleaned = String(tag).trim().replace(/\s+/g, '');
      if (!cleaned) return '';
      return cleaned.startsWith('#') ? cleaned.slice(0, 60) : `#${cleaned.slice(0, 59)}`;
    })
    .filter(Boolean)
    .slice(0, 12);

  const keywords = (Array.isArray(parsed.keywords) ? parsed.keywords : [])
    .map((kw) => String(kw).trim().slice(0, 60))
    .filter(Boolean)
    .slice(0, 18);

  return {
    title: String(parsed.title || input.clipTitle || 'YouTube Short').trim().slice(0, 100),
    description: String(parsed.description || input.clipDescription || '').trim().slice(0, 1900),
    hashtags: hashtags.length > 0 ? hashtags : ['#Shorts'],
    keywords,
  };
}

export interface ExistingCaptionDetectionResult {
  hasExistingCaptions: boolean;
  confidence: number;
  reason: string;
}

export async function detectExistingBurnedInCaptions(
  framePaths: string[]
): Promise<ExistingCaptionDetectionResult> {
  if (framePaths.length === 0) {
    return { hasExistingCaptions: false, confidence: 0, reason: 'No frames sampled.' };
  }

  assertGeminiKey();
  const ai = getGeminiClient();

  const imageParts: Array<{ inlineData: { mimeType: string; data: string } }> = [];
  for (const framePath of framePaths.slice(0, 3)) {
    try {
      const buf = await fsp.readFile(framePath);
      if (buf.length > 0) {
        imageParts.push({
          inlineData: {
            mimeType: 'image/jpeg',
            data: buf.toString('base64'),
          },
        });
      }
    } catch {
      // Ignore unreadable frame
    }
  }

  if (imageParts.length === 0) {
    return { hasExistingCaptions: false, confidence: 0, reason: 'No readable frames.' };
  }

  const response = await generateContentWithFallback(
    'detectExistingCaptions',
    ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    (model) =>
      ai.models.generateContent({
        model,
        contents: {
          parts: [
            ...imageParts,
            {
              text:
                'Inspect these sample frames from an uploaded video. Determine if the video ALREADY has burned-in ' +
                'spoken-dialogue captions or subtitles rendered onto the video (e.g., subtitle text bars, synced ' +
                'dialogue captions, or word-by-word Shorts/TikTok/Reels captions). ' +
                'Do NOT count small corner channel watermarks, logos, static UI overlays, news tickers, or incidental background signs/text. ' +
                'Return JSON with hasExistingCaptions (boolean), confidence (0-100 integer), and brief reason.',
            },
          ],
        },
        config: {
          ...(model === 'gemini-4-hydrogen'
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
          systemInstruction:
            'You are a video quality inspector. Accurately identify whether burned-in speech captions/subtitles already exist on screen.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              hasExistingCaptions: { type: Type.BOOLEAN },
              confidence: { type: Type.INTEGER },
              reason: { type: Type.STRING },
            },
            required: ['hasExistingCaptions', 'confidence', 'reason'],
          },
        },
      })
  );

  const parsed = parseJsonResponseText<Partial<ExistingCaptionDetectionResult>>(response.text, {});
  const confidence = Math.min(100, Math.max(0, Math.round(Number(parsed.confidence) || 0)));
  const hasExistingCaptions = Boolean(parsed.hasExistingCaptions) && confidence >= 65;

  return {
    hasExistingCaptions,
    confidence,
    reason: String(parsed.reason || '').trim().slice(0, 200),
  };
}

