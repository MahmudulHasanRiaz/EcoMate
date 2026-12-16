import { execFile } from 'child_process';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

/**
 * Server-side voice transcode (Boss 2026-12-16). Chrome's MediaRecorder
 * only produces WebM/Opus, which Messenger, Instagram and WhatsApp all
 * reject — so a Chrome voice reply could never be sent. The upload path
 * (storeChatMedia) now transcodes any voice container that is NOT
 * accepted by all three channels to M4A (AAC in an MP4 container): the
 * one format Messenger + Instagram + WhatsApp + website chat all play.
 * Client-side alternatives were rejected: WAV is huge and WhatsApp
 * rejects it; a pure-JS MP3 encoder still fails Instagram.
 *
 * Container mime alone is NOT proof of codec (Boss live 2026-12-17,
 * Android admin, Instagram "(#100) This attachment format is not
 * supported"): Android Chrome's MediaRecorder accepts a bare
 * `audio/mp4` request but encodes Opus inside the MP4 container
 * (`audio/mp4;codecs=opus`) — it has no AAC encoder. The old
 * container-only check passed that through as if it were Safari
 * MP4/AAC and Instagram rejected it. Passthrough candidates
 * (MP4/M4A/AAC mime) are therefore probed with ffprobe and pass
 * untouched ONLY when every audio stream is proven AAC; Opus (or any
 * non-AAC codec), a missing ffprobe, or a failed/empty probe all
 * transcode (fail-safe — never passthrough on doubt).
 *
 * ffmpeg ships in the backend runner image (apk add ffmpeg, gated at
 * image build). If ffmpeg is missing or fails, the upload fails clear
 * with an honest error — the original WebM is never stored as if it
 * were sendable (that would just fail later at the provider).
 *
 * Security: execFile with an argument array (no shell, no string
 * interpolation of user input — temp paths are server-generated), a
 * hard timeout, bounded stderr, the existing 5 MB / 120 s upload caps,
 * and a `-t` decode bound so a small-but-hours-long Opus file cannot
 * burn unbounded CPU. Output is verified (non-empty, MP4 `ftyp`
 * magic, size cap) before it is stored.
 */

const execFileAsync = promisify(execFile);

/** Containers every channel (Messenger/Instagram/WhatsApp/website)
 * accepts as-is; anything else audio gets transcoded to M4A. */
const UNIVERSAL_VOICE_MIME_TYPES = new Set([
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/x-aac',
]);

export const VOICE_TRANSCODE_TIMEOUT_MS = 30_000;
/** Decode bound: voice cap is 120 s; allow small container slack. */
export const VOICE_TRANSCODE_MAX_SECONDS = 125;

export type VoiceTranscodeFailure =
  | 'ffmpeg-missing'
  | 'ffmpeg-failed'
  | 'timeout'
  | 'empty-output'
  | 'too-large';

export class VoiceTranscodeError extends Error {
  constructor(
    readonly failure: VoiceTranscodeFailure,
    message: string,
  ) {
    super(message);
    this.name = 'VoiceTranscodeError';
  }
}

/** Declared `codecs=` parameter, lowercased, or null when absent.
 * Android Chrome declares `audio/mp4;codecs=opus`; Safari declares
 * `audio/mp4` or `audio/mp4;codecs=mp4a.40.2`. A declaration is a
 * hint, never proof — the bytes are probed before passthrough. */
export function declaredVoiceCodec(
  mimetype: string | null | undefined,
): string | null {
  const match = /;\s*codecs\s*=\s*"?([^";]+)"?/i.exec(mimetype ?? '');
  return match ? match[1].trim().toLowerCase() : null;
}

function isDeclaredAac(codec: string | null): boolean {
  return codec != null && (codec === 'aac' || codec.startsWith('mp4a'));
}

/**
 * Container-level decision (synchronous, mime only): true when this
 * voice upload must be transcoded before storage — WebM (Chrome),
 * OGG (Firefox — Instagram rejects it), WAV (WhatsApp rejects it),
 * MP3 (Instagram rejects it), AMR, any other audio container outside
 * the universal set, or a universal container whose DECLARED codec
 * is not AAC (`audio/mp4;codecs=opus`, Android Chrome). Non-audio
 * never transcodes.
 *
 * False here only means "passthrough CANDIDATE": the container could
 * still hide Opus behind a bare `audio/mp4` (multipart parsers may
 * also strip the codecs parameter). The upload path must confirm
 * with {@link resolveVoiceTranscode}, which probes the actual codec.
 */
export function needsVoiceTranscode(mimetype: string | null | undefined): boolean {
  const mime = (mimetype ?? '').split(';')[0].trim().toLowerCase();
  if (!mime.startsWith('audio/')) return false;
  if (!UNIVERSAL_VOICE_MIME_TYPES.has(mime)) return true;
  const declared = declaredVoiceCodec(mimetype);
  return declared != null && !isDeclaredAac(declared);
}

/**
 * Pure codec-probe decision: given the container mime and the audio
 * codec names ffprobe found in the bytes (null = probe unavailable,
 * failed, or found no audio stream), must this upload transcode?
 * Passthrough is allowed only for a universal container with a
 * non-AAC declaration absent AND every probed audio stream proven
 * AAC. Anything unproven transcodes (fail-safe).
 */
export function voiceTranscodeDecision(
  mimetype: string | null | undefined,
  probedCodecs: readonly string[] | null,
): boolean {
  if (needsVoiceTranscode(mimetype)) return true;
  const mime = (mimetype ?? '').split(';')[0].trim().toLowerCase();
  if (!mime.startsWith('audio/')) return false;
  if (!probedCodecs || probedCodecs.length === 0) return true;
  return probedCodecs.some(
    (codec) => codec.trim().toLowerCase() !== 'aac',
  );
}

export type VoiceTranscodeRunner = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: VoiceTranscodeRunner = async (file, args, options) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    windowsHide: true,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
};

/**
 * Probe the ACTUAL audio codec(s) in the uploaded bytes with ffprobe.
 * Returns the lowercased codec name of every audio stream, or null
 * when ffprobe is unavailable, fails, times out, or finds no audio
 * stream — callers must treat null as "unproven", never as AAC.
 */
export async function probeVoiceCodecs(
  buffer: Buffer,
  options: {
    ffprobePath?: string;
    timeoutMs?: number;
    run?: VoiceTranscodeRunner;
  } = {},
): Promise<string[] | null> {
  const run = options.run ?? defaultRunner;
  const ffprobe = options.ffprobePath ?? process.env.FFPROBE_PATH ?? 'ffprobe';
  const timeout = Math.min(
    options.timeoutMs ?? VOICE_TRANSCODE_TIMEOUT_MS,
    10_000,
  );
  const dir = await mkdtemp(join(tmpdir(), 'ecomate-voice-probe-'));
  const inputPath = join(dir, 'input');
  try {
    await writeFile(inputPath, buffer);
    const { stdout } = await run(
      ffprobe,
      [
        '-v',
        'error',
        '-select_streams',
        'a',
        '-show_entries',
        'stream=codec_name',
        '-of',
        'csv=p=0',
        inputPath,
      ],
      { timeout, maxBuffer: 64 * 1024 },
    );
    const codecs = stdout
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter(Boolean);
    return codecs.length > 0 ? codecs : null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Upload-path decision (storeChatMedia): must this voice upload be
 * transcoded to AAC-LC M4A before storage? Non-universal containers
 * and declared non-AAC codecs transcode without probing; passthrough
 * candidates (MP4/M4A/AAC mime) are probed and pass ONLY when proven
 * AAC — Opus-in-MP4 (Android Chrome), any other codec, and every
 * probe failure transcode instead of reaching Instagram as-is.
 */
export async function resolveVoiceTranscode(
  buffer: Buffer,
  mimetype: string | null | undefined,
  options: {
    ffprobePath?: string;
    timeoutMs?: number;
    run?: VoiceTranscodeRunner;
  } = {},
): Promise<boolean> {
  if (needsVoiceTranscode(mimetype)) return true;
  const mime = (mimetype ?? '').split(';')[0].trim().toLowerCase();
  if (!mime.startsWith('audio/')) return false;
  const probed = await probeVoiceCodecs(buffer, options);
  return voiceTranscodeDecision(mimetype, probed);
}

export interface TranscodedVoice {
  buffer: Buffer;
  /** Stored mime: AAC in an MP4 container. */
  mimetype: 'audio/mp4';
  extension: 'm4a';
  /** Probed from the transcoded file; null when ffprobe is unavailable. */
  durationSeconds: number | null;
}

export async function transcodeVoiceToM4a(
  buffer: Buffer,
  options: {
    maxBytes: number;
    ffmpegPath?: string;
    ffprobePath?: string;
    timeoutMs?: number;
    run?: VoiceTranscodeRunner;
  },
): Promise<TranscodedVoice> {
  const run = options.run ?? defaultRunner;
  const ffmpeg = options.ffmpegPath ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
  const ffprobe = options.ffprobePath ?? process.env.FFPROBE_PATH ?? 'ffprobe';
  const timeout = options.timeoutMs ?? VOICE_TRANSCODE_TIMEOUT_MS;

  const dir = await mkdtemp(join(tmpdir(), 'ecomate-voice-'));
  const inputPath = join(dir, 'input');
  const outputPath = join(dir, 'output.m4a');
  try {
    await writeFile(inputPath, buffer);
    try {
      await run(
        ffmpeg,
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          inputPath,
          '-vn',
          '-t',
          String(VOICE_TRANSCODE_MAX_SECONDS),
          '-ac',
          '1',
          '-c:a',
          'aac',
          // Explicit AAC-LC + 48 kHz (Chrome Opus native rate): never
          // rely on encoder defaults for profile/sample-rate — Meta
          // recipient players are strict about voice-note streams.
          '-profile:a',
          'aac_low',
          '-ar',
          '48000',
          '-b:a',
          '48k',
          '-movflags',
          '+faststart',
          '-f',
          'mp4',
          '-y',
          outputPath,
        ],
        { timeout, maxBuffer: 1024 * 1024 },
      );
    } catch (error) {
      throw classifyRunError(error, 'ffmpeg');
    }

    let out: Buffer;
    try {
      out = await readFile(outputPath);
    } catch {
      throw new VoiceTranscodeError(
        'empty-output',
        'ffmpeg produced no output file for this voice message',
      );
    }
    // MP4/M4A magic: box size (4 bytes) then 'ftyp'. Never store
    // bytes that are not really the container we claim they are.
    if (out.length < 8 || out.subarray(4, 8).toString('ascii') !== 'ftyp') {
      throw new VoiceTranscodeError(
        'empty-output',
        'ffmpeg output for this voice message is not a valid M4A file',
      );
    }
    if (out.length > options.maxBytes) {
      throw new VoiceTranscodeError(
        'too-large',
        `transcoded voice message is ${out.length} bytes, over the ${options.maxBytes} byte cap`,
      );
    }

    return {
      buffer: out,
      mimetype: 'audio/mp4',
      extension: 'm4a',
      durationSeconds: await probeDurationSeconds(run, ffprobe, outputPath, timeout),
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function classifyRunError(error: unknown, tool: string): VoiceTranscodeError {
  const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
  if (err?.code === 'ENOENT') {
    return new VoiceTranscodeError(
      'ffmpeg-missing',
      `${tool} is not installed on this server, so this voice message cannot be converted`,
    );
  }
  if (err?.killed || err?.signal === 'SIGTERM') {
    return new VoiceTranscodeError(
      'timeout',
      `${tool} timed out converting this voice message`,
    );
  }
  const detail = err instanceof Error ? err.message : String(error);
  return new VoiceTranscodeError(
    'ffmpeg-failed',
    `${tool} could not convert this voice message: ${detail}`,
  );
}

/** Best-effort duration probe; a missing ffprobe never fails the send
 * (the client-declared duration, already cap-validated, is kept). */
async function probeDurationSeconds(
  run: VoiceTranscodeRunner,
  ffprobe: string,
  filePath: string,
  timeout: number,
): Promise<number | null> {
  try {
    const { stdout } = await run(
      ffprobe,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: Math.min(timeout, 10_000), maxBuffer: 64 * 1024 },
    );
    const seconds = Number.parseFloat(stdout.trim());
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null;
  } catch {
    return null;
  }
}
