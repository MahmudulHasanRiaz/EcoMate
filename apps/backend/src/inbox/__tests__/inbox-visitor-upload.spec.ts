/**
 * Regression: visitor (customer-side) live-chat image upload failed on
 * every attempt with "Could not upload that file. Please try again."
 *
 * Root cause: the widget sends FormData with the file part FIRST and the
 * visitorToken field AFTER it. @fastify/multipart yields the file part as
 * soon as its header is seen, and `file.fields` is a live view of the
 * multipart body parsed *so far* — for a real phone photo (MBs) the
 * trailing token field has not arrived yet when `req.file()` resolves.
 * The old handler read `file.fields.visitorToken` BEFORE `toBuffer()`,
 * so it always got '' and `visitorConversation` threw
 * "Invalid visitor token" (401) for every upload, regardless of file
 * type/size. Tiny files masked the bug in tests because the whole body
 * arrived in one chunk.
 *
 * The fix drains the file stream first (`toBuffer()`), then reads the
 * fields; the widget also appends the token before the file as
 * belt-and-braces. These tests drive the REAL controller handler over a
 * REAL Fastify + @fastify/multipart server with a realistic 2 MB file
 * so the streaming race is exercised, not mocked away.
 */
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { HttpException } from '@nestjs/common';
import { InboxPublicController } from '../inbox-webhooks.controller';

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngBytes(size: number): Buffer {
  return Buffer.concat([PNG_HEADER, Buffer.alloc(Math.max(0, size - PNG_HEADER.length))]);
}

describe('InboxPublicController.upload — visitor token survives multipart part order', () => {
  let app: FastifyInstance;
  let port: number;
  let visitorUpload: jest.Mock;

  beforeAll(async () => {
    visitorUpload = jest.fn(async () => ({
      kind: 'image',
      url: 'https://cdn.example.com/up.png',
      mimeType: 'image/png',
      sizeBytes: 0,
      durationSeconds: null,
      name: 'up.png',
      mediaId: 'media-1',
      status: 'ok',
    }));
    const controller = new InboxPublicController({
      visitorUpload,
    } as never);
    app = Fastify();
    await app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024 } });
    app.post('/upload', async (req, reply) => {
      try {
        return await controller.upload('conv-1', req);
      } catch (err) {
        if (err instanceof HttpException) {
          return reply.status(err.getStatus()).send({ message: err.message });
        }
        throw err;
      }
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    visitorUpload.mockClear();
  });

  async function postUpload(fd: FormData) {
    return fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body: fd });
  }

  it('accepts the visitor token when the 2 MB file part comes FIRST (old widget order)', async () => {
    const fd = new FormData();
    fd.append(
      'file',
      new Blob([pngBytes(2 * 1024 * 1024)], { type: 'image/png' }),
      'photo.png',
    );
    fd.append('visitorToken', 'tok-visitor-1');
    const res = await postUpload(fd);
    expect(res.status).toBe(200);
    expect(visitorUpload).toHaveBeenCalledTimes(1);
    const [conversationId, token, file] = visitorUpload.mock.calls[0];
    expect(conversationId).toBe('conv-1');
    expect(token).toBe('tok-visitor-1');
    expect(file.mimetype).toBe('image/png');
    expect(file.size).toBe(2 * 1024 * 1024);
  });

  it('accepts the visitor token when it comes first, and the duration field', async () => {
    const fd = new FormData();
    fd.append('visitorToken', 'tok-visitor-2');
    fd.append('durationSeconds', '42');
    fd.append(
      'file',
      new Blob([pngBytes(2 * 1024 * 1024)], { type: 'image/png' }),
      'photo.png',
    );
    const res = await postUpload(fd);
    expect(res.status).toBe(200);
    const [, token, file] = visitorUpload.mock.calls[0];
    expect(token).toBe('tok-visitor-2');
    expect(file.durationSeconds).toBe(42);
  });

  it('still works for a tiny file sent file-first', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([pngBytes(12)], { type: 'image/png' }), 'tiny.png');
    fd.append('visitorToken', 'tok-visitor-3');
    const res = await postUpload(fd);
    expect(res.status).toBe(200);
    expect(visitorUpload.mock.calls[0][1]).toBe('tok-visitor-3');
  });

  it('forwards an empty token when none is sent (the service rejects it as Invalid visitor token)', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([pngBytes(1024)], { type: 'image/png' }), 'photo.png');
    const res = await postUpload(fd);
    expect(res.status).toBe(200);
    // The controller is a pass-through; InboxChannelsService
    // .visitorConversation() throws UnauthorizedException('Invalid visitor
    // token') for '' — verified by the service specs. The point here is
    // the controller must not invent or drop a token it was given.
    expect(visitorUpload.mock.calls[0][1]).toBe('');
  });
});
