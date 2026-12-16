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
 * accepted by all three channels to M4A (AAC in an MP4 container, mono
 * 32 kbps): the one format Messenger + Instagram + WhatsApp + website
 * chat all play. Safari MP4/M4A (and AAC) uploads pass through
 * untouched. Client-side alternatives were rejected: WAV is huge and
 * WhatsApp rejects it; a pure-JS MP3 encoder still fails Instagram.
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

/**
 * True when this voice upload must be transcoded before storage:
 * WebM (Chrome), OGG (Firefox — Instagram rejects it), WAV (WhatsApp
 * rejects it), MP3 (Instagram rejects it), AMR, or any other audio
 * container outside the universal set. Non-audio never transcodes.
 */
export function needsVoiceTranscode(mimetype: string | null | undefined): boolean {
  const mime = (mimetype ?? '').split(';')[0].trim().toLowerCase();
  if (!mime.startsWith('audio/')) return false;
  return !UNIVERSAL_VOICE_MIME_TYPES.has(mime);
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
