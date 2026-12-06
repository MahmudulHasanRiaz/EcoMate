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

  it('sits bottom-right and reserves its corner from the contact widget', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ enabled: true }));
    vi.stubGlobal('fetch', fetchMock);
    await renderWidget();
    const button = byLabel('Open live chat') as HTMLButtonElement;
    const wrapper = button.parentElement as HTMLDivElement;
    expect(wrapper.className).toContain('items-end');
    expect(wrapper.className).toContain('safe-area-inset-right');
    expect(wrapper.className).not.toContain('left-');
    expect(
      document.documentElement.style.getPropertyValue('--ecomate-live-chat-offset'),
    ).toBe('3.75rem');
    act(() => root.unmount());
    expect(
      document.documentElement.style.getPropertyValue('--ecomate-live-chat-offset'),
    ).toBe('');
  });
});
