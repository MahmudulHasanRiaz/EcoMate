// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mockConfig = vi.hoisted(() => ({
  current: null as any,
}));

vi.mock('@/context/StorefrontConfigContext', () => ({
  useStorefrontConfig: () => ({ config: mockConfig.current }),
}));

const mockSocket = vi.hoisted(() => ({
  connected: false,
  on: vi.fn(),
  emit: vi.fn(),
  disconnect: vi.fn(),
  timeout: vi.fn(() => ({
    emitWithAck: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
  })),
}));
vi.mock('socket.io-client', () => ({ io: vi.fn(() => mockSocket) }));

import WebsiteChatWidget from '../WebsiteChatWidget';

function baseConfig(overrides: any = {}) {
  return {
    store: { name: 'Test Store' },
    features: {},
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

async function renderWidget() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<WebsiteChatWidget />);
  });
  return container;
}

function byLabel(label: string) {
  return container.querySelector(`[aria-label="${label}"]`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function setValue(el: any, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
function jsonResponse(data: any, ok = true, status = 200) {
  return { ok, status, json: async () => data };
}

describe('WebsiteChatWidget', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockConfig.current = baseConfig();
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.unstubAllGlobals();
  });

  it('renders nothing when the public status is disabled', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ enabled: false }));
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/inbox/public/website/status',
      expect.anything(),
    );
    expect(byLabel('Open live chat')).toBeNull();
  });

  it('renders nothing and does not fetch when the contact-widget setting is off', async () => {
    mockConfig.current = baseConfig({ contactWidget: { liveChatEnabled: false } });
    const fetchMock = vi.fn(async () => jsonResponse({ enabled: true }));
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(byLabel('Open live chat')).toBeNull();
  });

  it('renders nothing and does not fetch when the landing page turned the widget off', async () => {
    document.documentElement.dataset.ecomateLandingContactWidget = 'off';
    try {
      const fetchMock = vi.fn(async () => jsonResponse({ enabled: true }));
      vi.stubGlobal('fetch', fetchMock);
      await renderWidget();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(byLabel('Open live chat')).toBeNull();
    } finally {
      delete document.documentElement.dataset.ecomateLandingContactWidget;
    }
  });

  it('starts conversationally: phone bubble, optional name, then chat', async () => {
    const calls: { url: string; init?: any }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, init });
      if (url.endsWith('/status')) return jsonResponse({ enabled: true });
      if (url.endsWith('/conversations')) return jsonResponse({ conversationId: 'conv-1', visitorToken: 'tok-1' });
      if (url.endsWith('/conv-1/profile')) return jsonResponse({ ok: true, customerName: 'Ayesha' });
      if (url.endsWith('/conv-1/messages')) return jsonResponse({ id: 'm1', body: 'Hello there', direction: 'INBOUND', createdAt: '2026-12-06T00:00:00Z' });
      return jsonResponse({}, false, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    await act(async () => (byLabel('Open live chat') as HTMLButtonElement).click());
    expect(container.textContent).toContain('Please share your mobile number');
    expect(byLabel('Phone (optional)')).toBeNull();
    const phoneInput = byLabel('Mobile number') as HTMLTextAreaElement;
    await act(async () => setValue(phoneInput, '123'));
    await act(async () => (byLabel('Send message') as HTMLButtonElement).click());
    expect(container.textContent).toContain('valid mobile number');
    expect(calls.some((c) => c.url.endsWith('/conversations'))).toBe(false);
    await act(async () => setValue(phoneInput, '01712345678'));
    await act(async () => { (byLabel('Send message') as HTMLButtonElement).click(); await sleep(500); });
    expect(container.textContent).toContain('+8801712345678');
    expect(container.textContent).toContain('What should we call you?');
    const nameInput = byLabel('Name (optional)') as HTMLTextAreaElement;
    await act(async () => setValue(nameInput, 'Ayesha'));
    await act(async () => { (byLabel('Send message') as HTMLButtonElement).click(); await sleep(450); });
    expect(container.textContent).toContain('Nice to meet you, Ayesha');
    const messageInput = byLabel('Message') as HTMLTextAreaElement;
    await act(async () => setValue(messageInput, 'Hello there'));
    await act(async () => (byLabel('Send message') as HTMLButtonElement).click());
    expect(container.textContent).toContain('Hello there');
    expect(window.localStorage.getItem('ecomate.websiteChat.conversationId')).toBe('conv-1');
    const create = calls.find((c) => c.url.endsWith('/conversations'));
    expect(JSON.parse(create!.init.body)).toEqual({ phone: '+8801712345678' });
    const profile = calls.find((c) => c.url.endsWith('/conv-1/profile'));
    expect(JSON.parse(profile!.init.body)).toEqual({ visitorToken: 'tok-1', name: 'Ayesha' });
    const send = calls.find((c) => c.url.endsWith('/conv-1/messages'));
    expect(JSON.parse(send!.init.body).clientMessageId.length).toBeGreaterThan(8);
  });

  it('lets the visitor skip the optional name and chat', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/status')) return jsonResponse({ enabled: true });
      if (url.endsWith('/conversations')) return jsonResponse({ conversationId: 'conv-2', visitorToken: 'tok-2' });
      return jsonResponse({}, false, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    await act(async () => (byLabel('Open live chat') as HTMLButtonElement).click());
    await act(async () => setValue(byLabel('Mobile number'), '8801812345678'));
    await act(async () => { (byLabel('Send message') as HTMLButtonElement).click(); await sleep(500); });
    const skip = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Skip') as HTMLButtonElement;
    expect(skip).toBeTruthy();
    await act(async () => { skip.click(); await sleep(450); });
    expect(container.textContent).toContain('No problem. How can we help?');
    expect(byLabel('Message')).not.toBeNull();
  });

  it('known phone is greeted by name and never asked again', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/status')) return jsonResponse({ enabled: true });
      if (url.endsWith('/conversations')) {
        return jsonResponse({ conversationId: 'conv-3', visitorToken: 'tok-3', knownName: 'Ayesha' });
      }
      return jsonResponse({}, false, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    await act(async () => (byLabel('Open live chat') as HTMLButtonElement).click());
    await act(async () => setValue(byLabel('Mobile number'), '01712345678'));
    await act(async () => { (byLabel('Send message') as HTMLButtonElement).click(); await sleep(500); });
    expect(container.textContent).toContain('Welcome back, Ayesha! How can we help?');
    expect(container.textContent).not.toContain('What should we call you?');
    expect(byLabel('Name (optional)')).toBeNull();
    expect(byLabel('Message')).not.toBeNull();
  });

  it('loads an existing thread for a returning visitor, hiding internal notes', async () => {
    window.localStorage.setItem('ecomate.websiteChat.conversationId', 'conv-9');
    window.localStorage.setItem('ecomate.websiteChat.visitorToken', 'tok-9');
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/status')) return jsonResponse({ enabled: true });
      if (url.includes('/conv-9/messages')) {
        return jsonResponse({
          items: [
            { id: 'm2', body: 'Store reply', direction: 'OUTBOUND', createdAt: '2026-12-06T01:00:00Z' },
            { id: 'm-note', body: 'secret note', direction: 'INTERNAL_NOTE', createdAt: '2026-12-06T00:30:00Z' },
            { id: 'm1', body: 'Visitor question', direction: 'INBOUND', createdAt: '2026-12-06T00:00:00Z' },
          ],
          nextCursor: null,
        });
      }
      return jsonResponse({}, false, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    await act(async () => {
      (byLabel('Open live chat') as HTMLButtonElement).click();
    });
    expect(byLabel('Mobile number')).toBeNull();
    expect(container.textContent).toContain('Visitor question');
    expect(container.textContent).toContain('Store reply');
    expect(container.textContent).not.toContain('secret note');
    expect(
      fetchMock.mock.calls.some(([url]: any[]) =>
        String(url).includes('visitorToken=tok-9'),
      ),
    ).toBe(true);
  });

  it('announces live-chat availability to the support menu instead of stacking', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ enabled: true }));
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    const button = byLabel('Open live chat') as HTMLButtonElement;
    const wrapper = button.parentElement as HTMLDivElement;
    expect(wrapper.className).toContain('items-end');
    expect(wrapper.className).toContain('safe-area-inset-right');
    expect(wrapper.className).toContain('--ecomate-chat-bottom-mobile');
    expect(wrapper.className).not.toContain('left-');
    expect(document.documentElement.dataset.ecomateLiveChat).toBe('1');
    act(() => root.unmount());
    expect(document.documentElement.dataset.ecomateLiveChat).toBeUndefined();
  });
});

describe('WebsiteChatWidget rich messages', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.unstubAllGlobals();
  });

  it('renders quote, image, voice and catalog cards, and orders from the catalog in chat', async () => {
    window.localStorage.setItem('ecomate.websiteChat.conversationId', 'conv-9');
    window.localStorage.setItem('ecomate.websiteChat.visitorToken', 'tok-9');
    const calls: { url: string; init?: any }[] = [];
    let messageCalls = 0;
    const thread = () => ({
      items: [
        {
          id: 'm-cat',
          body: 'Here are some picks',
          direction: 'OUTBOUND',
          createdAt: '2026-12-07T01:00:00Z',
          catalog: {
            products: [
              {
                productId: 'p1',
                name: 'Panjabi',
                price: 1200,
                url: '/product/panjabi',
                variants: [{ variantId: 'v1', variantName: 'Red / L', price: 1100 }],
              },
            ],
          },
        },
        {
          id: 'm2',
          body: 'Yes, size L is in stock',
          direction: 'OUTBOUND',
          createdAt: '2026-12-07T00:30:00Z',
          replyToMessageId: 'm1',
          quoted: { messageId: 'm1', body: 'Do you have this in red?', direction: 'INBOUND', senderLabel: 'Customer' },
        },
        {
          id: 'm3',
          body: '',
          direction: 'OUTBOUND',
          createdAt: '2026-12-07T00:20:00Z',
          attachment: { kind: 'image', url: 'https://cdn.example.com/p.jpg', name: 'p.jpg' },
        },
        {
          id: 'm4',
          body: '',
          direction: 'INBOUND',
          createdAt: '2026-12-07T00:10:00Z',
          attachment: { kind: 'voice', url: 'https://cdn.example.com/v.webm' },
        },
      ],
      nextCursor: null,
    });
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, init });
      if (url.includes('/status')) return jsonResponse({ enabled: true });
      if (url.includes('/conv-9/messages')) {
        messageCalls += 1;
        if (messageCalls > 1) {
          // After ordering, the thread reload shows the order banner.
          return jsonResponse({
            items: [
              {
                id: 'm-ord',
                body: 'Order ORD-1 placed · ৳1,100',
                direction: 'INBOUND',
                createdAt: '2026-12-07T02:00:00Z',
                catalogOrder: { orderId: 'o1', displayId: 'ORD-1', total: 1100 },
              },
              ...thread().items,
            ],
            nextCursor: null,
          });
        }
        return jsonResponse(thread());
      }
      if (url.includes('/catalog-order')) return jsonResponse({ orderId: 'o1', displayId: 'ORD-1', total: 1100 });
      return jsonResponse({}, false, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    await act(async () => { (byLabel('Open live chat') as HTMLButtonElement).click(); await sleep(100); });
    expect(container.textContent).toContain('Do you have this in red?');
    expect(container.querySelector('img[src="https://cdn.example.com/p.jpg"]')).not.toBeNull();
    expect(container.querySelector('audio[src="https://cdn.example.com/v.webm"]')).not.toBeNull();
    expect(container.textContent).toContain('Panjabi');
    const orderButton = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Order ·'),
    ) as HTMLButtonElement;
    expect(orderButton).toBeTruthy();
    // First tap asks for the delivery address instead of ordering blind.
    await act(async () => { orderButton.click(); await sleep(50); });
    expect(byLabel('Delivery address')).not.toBeNull();
    expect(calls.some((c) => c.url.includes('/catalog-order'))).toBe(false);
    await act(async () => setValue(byLabel('Delivery address'), 'Dhaka'));
    await act(async () => { orderButton.click(); await sleep(200); });
    const orderCall = calls.find((c) => c.url.includes('/catalog-order'));
    expect(orderCall).toBeTruthy();
    expect(JSON.parse(orderCall!.init.body)).toEqual(
      expect.objectContaining({
        messageId: 'm-cat',
        items: [{ productId: 'p1', variantId: 'v1', quantity: 1 }],
        address: 'Dhaka',
      }),
    );
    expect(container.textContent).toContain('Order ORD-1 placed');
    // Reply: picking a message shows the reply preview in the composer.
    const replyButton = container.querySelector('[aria-label="Reply to this message"]') as HTMLButtonElement;
    expect(replyButton).not.toBeNull();
    await act(async () => { replyButton.click(); await sleep(50); });
    expect(container.textContent).toContain('Replying to');
  });

  it('sends visitorToken before the file in the upload FormData (multipart part order)', async () => {
    // Regression: the widget used to append the file FIRST and the
    // visitorToken after it. @fastify/multipart yields the file part as
    // soon as its header is seen, so for a real phone photo the server
    // read file.fields BEFORE the trailing token field had arrived and
    // every customer image upload failed with "Invalid visitor token".
    // The token must travel before the file part.
    window.localStorage.setItem('ecomate.websiteChat.conversationId', 'conv-9');
    window.localStorage.setItem('ecomate.websiteChat.visitorToken', 'tok-9');
    const calls: { url: string; init?: any }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, init });
      if (url.includes('/status')) return jsonResponse({ enabled: true });
      if (url.includes('/conv-9/messages') && init?.method === 'POST') {
        return jsonResponse({
          message: {
            id: 'm-new',
            body: '',
            direction: 'INBOUND',
            createdAt: '2026-12-07T03:00:00Z',
            attachment: { kind: 'image', url: 'https://cdn.example.com/up.png', name: 'photo.png' },
          },
        });
      }
      if (url.includes('/conv-9/messages')) return jsonResponse({ items: [], nextCursor: null });
      if (url.includes('/conv-9/upload')) {
        return jsonResponse({
          kind: 'image',
          url: 'https://cdn.example.com/up.png',
          mimeType: 'image/png',
          name: 'photo.png',
          mediaId: 'm1',
          status: 'ok',
        });
      }
      return jsonResponse({}, false, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    await act(async () => { (byLabel('Open live chat') as HTMLButtonElement).click(); await sleep(100); });
    const input = container.querySelector(
      'input[aria-label="Attach photo, video or voice message"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'photo.png', { type: 'image/png' });
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(200);
    });
    const uploadCall = calls.find((c) => c.url.includes('/conv-9/upload'));
    expect(uploadCall).toBeTruthy();
    const body = uploadCall!.init.body as FormData;
    expect([...body.keys()]).toEqual(['visitorToken', 'file']);
    expect(body.get('visitorToken')).toBe('tok-9');
    expect(container.textContent).not.toContain('Could not upload that file');
  });

  it('renders a clean placeholder for expired and blocked media, never a broken link', async () => {
    window.localStorage.setItem('ecomate.websiteChat.conversationId', 'conv-9');
    window.localStorage.setItem('ecomate.websiteChat.visitorToken', 'tok-9');
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/status')) return jsonResponse({ enabled: true });
      if (url.includes('/conv-9/messages')) {
        return jsonResponse({
          items: [
            {
              id: 'm-exp',
              body: '',
              direction: 'OUTBOUND',
              createdAt: '2026-12-07T00:20:00Z',
              attachment: { kind: 'image', url: 'https://cdn.example.com/gone.png', mediaId: 'gone-1', status: 'expired' },
            },
            {
              id: 'm-blocked',
              body: '',
              direction: 'INBOUND',
              createdAt: '2026-12-07T00:10:00Z',
              attachment: { kind: 'voice', url: 'https://cdn.example.com/v.webm', mediaId: 'v-1', status: 'blocked' },
            },
          ],
          nextCursor: null,
        });
      }
      return jsonResponse({}, false, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    await act(async () => { (byLabel('Open live chat') as HTMLButtonElement).click(); await sleep(100); });
    expect(container.textContent).toContain('This photo is no longer available.');
    expect(container.textContent).toContain('This voice message was removed by the store.');
    expect(container.querySelector('img[src="https://cdn.example.com/gone.png"]')).toBeNull();
    expect(container.querySelector('audio[src="https://cdn.example.com/v.webm"]')).toBeNull();
  });

  it('reactions, edit, delete, seen-per-message, timestamps, tombstone, quick replies, video accept', async () => {
    window.localStorage.setItem('ecomate.websiteChat.conversationId', 'conv-9');
    window.localStorage.setItem('ecomate.websiteChat.visitorToken', 'tok-9');
    const calls: { url: string; init?: any }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, init });
      if (url.includes('/status')) return jsonResponse({ enabled: true });
      if (url.includes('/reactions')) {
        const emoji = JSON.parse(init.body).emoji;
        return jsonResponse({ messageId: 'm-store', emoji: emoji || null, reactions: emoji ? [{ emoji, actorType: 'CUSTOMER', actorKey: 'customer:visitor' }] : [] });
      }
      if (init?.method === 'PATCH') return jsonResponse({ id: 'm-mine-2', body: JSON.parse(init.body).body, direction: 'INBOUND', createdAt: '2026-12-07T00:12:00Z', editedAt: '2026-12-07T00:13:00Z' });
      if (init?.method === 'DELETE') return jsonResponse({ id: 'm-mine-2', body: '', direction: 'INBOUND', createdAt: '2026-12-07T00:12:00Z', deletedAt: '2026-12-07T00:14:00Z' });
      if (url.includes('/conv-9/messages') && init?.method === 'POST') {
        return jsonResponse({ id: 'm-qr', body: JSON.parse(init.body).body, direction: 'INBOUND', createdAt: '2026-12-07T00:15:00Z' });
      }
      if (url.includes('/conv-9/messages')) {
        return jsonResponse({
          items: [
            { id: 'm-store', body: 'Pick one', direction: 'OUTBOUND', createdAt: '2026-12-07T00:11:00Z', quickReplies: ['Yes please'], reactions: [{ emoji: '👍', actorType: 'STAFF', actorKey: 'staff:u1' }] },
            { id: 'm-mine-2', body: 'second mine', direction: 'INBOUND', status: 'SENT', createdAt: '2026-12-07T00:12:00Z' },
            { id: 'm-mine-1', body: 'first mine', direction: 'INBOUND', status: 'READ', createdAt: '2026-12-07T00:10:00Z' },
            { id: 'm-gone', body: '', direction: 'OUTBOUND', createdAt: '2026-12-07T00:09:00Z', deletedAt: '2026-12-07T00:09:30Z' },
          ],
          nextCursor: null,
        });
      }
      return jsonResponse({}, false, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    await act(async () => { (byLabel('Open live chat') as HTMLButtonElement).click(); await sleep(100); });

    // Tombstone + reaction chip + seen-per-message + timestamps.
    expect(container.textContent).toContain('This message was deleted');
    expect(byLabel('👍 reaction')).not.toBeNull();
    expect(container.textContent).toContain('Seen');
    expect(container.textContent).toContain('Sent');
    expect(container.textContent).toMatch(/\d{1,2}:\d{2}/);

    // Video in accept list.
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput.accept).toContain('video/mp4');
    expect(fileInput.accept).toContain('video/webm');

    // React via picker on the store message, then toggle off via chip.
    const reactButtons = container.querySelectorAll('[aria-label="React to this message"]');
    // Rendered order: m-mine-1, m-store, m-mine-2 (tombstone has no actions).
    await act(async () => (reactButtons[1] as HTMLButtonElement).click());
    await act(async () => (byLabel('React with ❤️') as HTMLButtonElement).click());
    const reactionCall = calls.find((c) => c.url.includes('/messages/m-store/reactions'));
    expect(reactionCall).toBeTruthy();
    expect(JSON.parse(reactionCall!.init.body)).toEqual({ visitorToken: 'tok-9', emoji: '❤️' });
    await act(async () => (byLabel('❤️ reaction') as HTMLButtonElement).click());
    const reactionCalls = calls.filter((c) => c.url.includes('/reactions'));
    expect(JSON.parse(reactionCalls[reactionCalls.length - 1].init.body).emoji).toBe('');

    // Edit own message inline.
    const editButtons = container.querySelectorAll('[aria-label="Edit this message"]');
    await act(async () => (editButtons[editButtons.length - 1] as HTMLButtonElement).click());
    const editBox = byLabel('Edit message') as HTMLTextAreaElement;
    await act(async () => setValue(editBox, 'second mine (fixed)'));
    const save = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Save') as HTMLButtonElement;
    await act(async () => save.click());
    const patch = calls.find((c) => c.init?.method === 'PATCH');
    expect(patch!.url).toContain('/messages/m-mine-2');
    expect(JSON.parse(patch!.init.body)).toEqual({ visitorToken: 'tok-9', body: 'second mine (fixed)' });
    expect(container.textContent).toContain('Edited');

    // Delete own message with inline confirm.
    const deleteButtons = container.querySelectorAll('[aria-label="Delete this message"]');
    await act(async () => (deleteButtons[deleteButtons.length - 1] as HTMLButtonElement).click());
    expect(container.textContent).toContain('Delete this message?');
    const confirm = [...container.querySelectorAll('button')].filter((b) => b.textContent === 'Delete').pop() as HTMLButtonElement;
    await act(async () => confirm.click());
    const del = calls.find((c) => c.init?.method === 'DELETE');
    expect(del!.url).toContain('/messages/m-mine-2');
    expect(JSON.parse(del!.init.body)).toEqual({ visitorToken: 'tok-9' });

    // Quick-reply chip sends its text.
    const chip = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Yes please') as HTMLButtonElement;
    expect(chip).toBeTruthy();
    await act(async () => chip.click());
    const qrSend = calls.filter((c) => c.url.endsWith('/conv-9/messages') && c.init?.method === 'POST').pop();
    expect(JSON.parse(qrSend!.init.body).body).toBe('Yes please');
  });
});
