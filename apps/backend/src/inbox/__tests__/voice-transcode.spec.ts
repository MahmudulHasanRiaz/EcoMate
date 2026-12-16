import { execFileSync } from 'child_process';
import { writeFileSync } from 'fs';
import {
  VoiceTranscodeError,
  declaredVoiceCodec,
  needsVoiceTranscode,
  probeVoiceCodecs,
  resolveVoiceTranscode,
  transcodeVoiceToM4a,
  voiceTranscodeDecision,
  type VoiceTranscodeRunner,
} from '../voice-transcode';

const MAX = 5 * 1024 * 1024;
// Minimal MP4/M4A magic: box size + 'ftyp' + brand.
const M4A_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypM4A ', 'ascii'),
  Buffer.alloc(64),
]);

describe('needsVoiceTranscode decision (Boss 2026-12-16)', () => {
  it('transcodes containers at least one channel rejects', () => {
    // Chrome WebM: rejected by Messenger, Instagram and WhatsApp.
    expect(needsVoiceTranscode('audio/webm')).toBe(true);
    expect(needsVoiceTranscode('audio/webm;codecs=opus')).toBe(true);
    // Firefox OGG/Opus and MP3: Instagram rejects. WAV: WhatsApp rejects.
    expect(needsVoiceTranscode('audio/ogg;codecs=opus')).toBe(true);
    expect(needsVoiceTranscode('audio/mpeg')).toBe(true);
    expect(needsVoiceTranscode('audio/wav')).toBe(true);
    expect(needsVoiceTranscode('audio/amr')).toBe(true);
    // Any other audio container is not universal either.
    expect(needsVoiceTranscode('audio/flac')).toBe(true);
  });

  it('keeps universally accepted containers as passthrough candidates (Safari MP4)', () => {
    // Candidate only — resolveVoiceTranscode still probes the codec
    // before anything is stored untouched (Boss 2026-12-17).
    expect(needsVoiceTranscode('audio/mp4')).toBe(false);
    expect(needsVoiceTranscode('audio/mp4;codecs=mp4a.40.2')).toBe(false);
    expect(needsVoiceTranscode('audio/x-m4a')).toBe(false);
    expect(needsVoiceTranscode('audio/aac')).toBe(false);
  });

  it('transcodes a universal container declaring a non-AAC codec (Android Chrome Opus-in-MP4)', () => {
    // Boss live 2026-12-17: Android admin voice -> Instagram
    // "(#100) This attachment format is not supported".
    expect(needsVoiceTranscode('audio/mp4;codecs=opus')).toBe(true);
    expect(needsVoiceTranscode('audio/mp4; codecs="opus"')).toBe(true);
    expect(needsVoiceTranscode('audio/x-m4a;codecs=opus')).toBe(true);
    expect(declaredVoiceCodec('audio/mp4;codecs=opus')).toBe('opus');
    expect(declaredVoiceCodec('audio/mp4')).toBeNull();
  });

  it('never transcodes non-audio or missing mime', () => {
    expect(needsVoiceTranscode('image/png')).toBe(false);
    expect(needsVoiceTranscode('video/webm')).toBe(false);
    expect(needsVoiceTranscode(null)).toBe(false);
    expect(needsVoiceTranscode(undefined)).toBe(false);
    expect(needsVoiceTranscode('')).toBe(false);
  });
});

describe('codec probe decision (Boss 2026-12-17, IG #100)', () => {
  const probeRun =
    (stdout: string): VoiceTranscodeRunner =>
    async () => ({ stdout, stderr: '' });

  it('opus-in-MP4 transcodes even when the mime hides the codec', async () => {
    // Bare audio/mp4 (codecs param stripped by the multipart parser)
    // but the bytes are Opus — the exact Android Chrome recording.
    expect(voiceTranscodeDecision('audio/mp4', ['opus'])).toBe(true);
    await expect(
      resolveVoiceTranscode(Buffer.from('opus-in-mp4'), 'audio/mp4', {
        run: probeRun('opus\n'),
      }),
    ).resolves.toBe(true);
    // Declared opus transcodes without needing the probe at all.
    await expect(
      resolveVoiceTranscode(Buffer.from('x'), 'audio/mp4;codecs=opus', {
        run: async () => {
          throw new Error('probe must not run for declared opus');
        },
      }),
    ).resolves.toBe(true);
  });

  it('proven AAC passes through untouched', async () => {
    expect(voiceTranscodeDecision('audio/mp4', ['aac'])).toBe(false);
    expect(voiceTranscodeDecision('audio/x-m4a', ['aac'])).toBe(false);
    expect(voiceTranscodeDecision('audio/aac', ['aac'])).toBe(false);
    await expect(
      resolveVoiceTranscode(Buffer.from('safari-m4a'), 'audio/mp4', {
        run: probeRun('aac\n'),
      }),
    ).resolves.toBe(false);
  });

  it('any non-AAC stream transcodes (mixed streams included)', () => {
    expect(voiceTranscodeDecision('audio/mp4', ['aac', 'opus'])).toBe(true);
    expect(voiceTranscodeDecision('audio/mp4', ['mp3'])).toBe(true);
    expect(voiceTranscodeDecision('audio/mp4', ['alac'])).toBe(true);
  });

  it('probe failure / unavailable / empty transcodes (fail-safe)', async () => {
    expect(voiceTranscodeDecision('audio/mp4', null)).toBe(true);
    expect(voiceTranscodeDecision('audio/mp4', [])).toBe(true);
    const enoent: VoiceTranscodeRunner = async () => {
      const err = new Error('spawn ffprobe ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    };
    await expect(probeVoiceCodecs(Buffer.from('x'), { run: enoent })).resolves.toBeNull();
    await expect(
      resolveVoiceTranscode(Buffer.from('x'), 'audio/mp4', { run: enoent }),
    ).resolves.toBe(true);
    // ffprobe ran but found no audio stream: unproven, transcode.
    await expect(
      resolveVoiceTranscode(Buffer.from('x'), 'audio/mp4', {
        run: probeRun(''),
      }),
    ).resolves.toBe(true);
  });

  it('non-audio and non-universal containers never probe', async () => {
    const noProbe: VoiceTranscodeRunner = async () => {
      throw new Error('probe must not run');
    };
    await expect(
      resolveVoiceTranscode(Buffer.from('x'), 'image/png', { run: noProbe }),
    ).resolves.toBe(false);
    await expect(
      resolveVoiceTranscode(Buffer.from('x'), 'audio/webm;codecs=opus', {
        run: noProbe,
      }),
    ).resolves.toBe(true);
  });

  it('real ffprobe: Opus-in-MP4 bytes probe as opus, AAC M4A as aac', async () => {
    let hasFfmpeg = true;
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
      execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) {
      // No probe available: candidate must transcode, never pass.
      await expect(
        resolveVoiceTranscode(Buffer.from('x'), 'audio/mp4'),
      ).resolves.toBe(true);
      return;
    }
    const opusMp4 = execFileSync(
      'ffmpeg',
      [
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:a', 'libopus', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
      ],
      { maxBuffer: MAX },
    );
    await expect(probeVoiceCodecs(opusMp4)).resolves.toEqual(['opus']);
    await expect(
      resolveVoiceTranscode(opusMp4, 'audio/mp4'),
    ).resolves.toBe(true);
    const aacM4a = execFileSync(
      'ffmpeg',
      [
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:a', 'aac', '-profile:a', 'aac_low', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
      ],
      { maxBuffer: MAX },
    );
    await expect(probeVoiceCodecs(aacM4a)).resolves.toEqual(['aac']);
    await expect(
      resolveVoiceTranscode(aacM4a, 'audio/mp4'),
    ).resolves.toBe(false);
  }, 30_000);
});

describe('transcodeVoiceToM4a', () => {
  it('runs ffmpeg via argument array (no shell) to mono AAC-LC 48kHz 48k M4A', async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const run: VoiceTranscodeRunner = async (file, args) => {
      calls.push({ file, args });
      if (file === 'ffmpeg') {
        writeFileSync(args[args.length - 1], M4A_BYTES);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '7.42\n', stderr: '' }; // ffprobe duration
    };
    const out = await transcodeVoiceToM4a(Buffer.from('webm-bytes'), {
      maxBytes: MAX,
      run,
    });
    expect(out.mimetype).toBe('audio/mp4');
    expect(out.extension).toBe('m4a');
    expect(out.buffer.equals(M4A_BYTES)).toBe(true);
    expect(out.durationSeconds).toBe(7);
    const ffmpegCall = calls.find((c) => c.file === 'ffmpeg')!;
    expect(ffmpegCall.args).toEqual(
      expect.arrayContaining(['-ac', '1', '-c:a', 'aac', '-profile:a', 'aac_low', '-ar', '48000', '-b:a', '48k', '-f', 'mp4']),
    );
    // Input/output are server-generated temp paths, never user input.
    expect(ffmpegCall.args).not.toContain('webm-bytes');
  });

  it('fails clear (ffmpeg-missing) when ffmpeg is not installed', async () => {
    const run: VoiceTranscodeRunner = async () => {
      const err = new Error('spawn ffmpeg ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    };
    await expect(
      transcodeVoiceToM4a(Buffer.from('x'), { maxBytes: MAX, run }),
    ).rejects.toMatchObject({ failure: 'ffmpeg-missing' });
  });

  it('fails clear (ffmpeg-failed) on corrupt input, never fakes output', async () => {
    const run: VoiceTranscodeRunner = async () => {
      throw new Error('Invalid data found when processing input');
    };
    const err = await transcodeVoiceToM4a(Buffer.from('not audio'), {
      maxBytes: MAX,
      run,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(VoiceTranscodeError);
    expect(err.failure).toBe('ffmpeg-failed');
  });

  it('fails clear (timeout) when ffmpeg is killed by the timeout', async () => {
    const run: VoiceTranscodeRunner = async () => {
      const err = new Error('killed') as Error & { killed: boolean; signal: string };
      err.killed = true;
      err.signal = 'SIGTERM';
      throw err;
    };
    await expect(
      transcodeVoiceToM4a(Buffer.from('x'), { maxBytes: MAX, run }),
    ).rejects.toMatchObject({ failure: 'timeout' });
  });

  it('rejects empty/non-M4A output and over-cap output', async () => {
    const garbage: VoiceTranscodeRunner = async (_file, args) => {
      writeFileSync(args[args.length - 1], Buffer.from('not an m4a file at all'));
      return { stdout: '', stderr: '' };
    };
    await expect(
      transcodeVoiceToM4a(Buffer.from('x'), { maxBytes: MAX, run: garbage }),
    ).rejects.toMatchObject({ failure: 'empty-output' });

    const huge: VoiceTranscodeRunner = async (_file, args) => {
      writeFileSync(args[args.length - 1], Buffer.concat([M4A_BYTES, Buffer.alloc(2048)]));
      return { stdout: '', stderr: '' };
    };
    await expect(
      transcodeVoiceToM4a(Buffer.from('x'), { maxBytes: 1024, run: huge }),
    ).rejects.toMatchObject({ failure: 'too-large' });
  });

  it('keeps the transcode when ffprobe is unavailable (duration null)', async () => {
    const run: VoiceTranscodeRunner = async (file, args) => {
      if (file === 'ffmpeg') {
        writeFileSync(args[args.length - 1], M4A_BYTES);
        return { stdout: '', stderr: '' };
      }
      const err = new Error('spawn ffprobe ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    };
    const out = await transcodeVoiceToM4a(Buffer.from('x'), { maxBytes: MAX, run });
    expect(out.durationSeconds).toBeNull();
    expect(out.buffer.length).toBe(M4A_BYTES.length);
  });

  // Real-binary proof when ffmpeg exists (dev + GitHub runner + the
  // production image): a Chrome-style WebM/Opus recording becomes a
  // playable M4A. Where ffmpeg is absent the honest failure is the
  // expected behaviour, so assert that instead of skipping silently.
  it('real ffmpeg: WebM/Opus in, valid M4A out (or honest missing failure)', async () => {
    let hasFfmpeg = true;
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) {
      await expect(
        transcodeVoiceToM4a(Buffer.from('x'), { maxBytes: MAX }),
      ).rejects.toMatchObject({ failure: 'ffmpeg-missing' });
      return;
    }
    const webm = execFileSync(
      'ffmpeg',
      [
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-c:a', 'libopus', '-f', 'webm', 'pipe:1',
      ],
      { maxBuffer: MAX },
    );
    expect(webm.subarray(0, 4)).toEqual(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const out = await transcodeVoiceToM4a(webm, { maxBytes: MAX });
    expect(out.mimetype).toBe('audio/mp4');
    expect(out.buffer.subarray(4, 8).toString('ascii')).toBe('ftyp');
    expect(out.durationSeconds).toBe(2);
    // faststart proof: moov atom before mdat, so recipient players
    // can start (and know duration) without the whole file.
    const moov = out.buffer.indexOf(Buffer.from('moov'));
    const mdat = out.buffer.indexOf(Buffer.from('mdat'));
    expect(moov).toBeGreaterThan(0);
    expect(mdat).toBeGreaterThan(moov);
    expect(out.buffer.length).toBeLessThan(webm.length * 4);
  }, 30_000);
});
