import '@testing-library/jest-dom/vitest';
import { vi, beforeEach, afterEach, afterAll } from 'vitest';

// Node >=22 exposes an experimental global `localStorage` that is unavailable
// unless `--localstorage-file` is provided. Because the key already exists on
// globalThis, vitest skips populating jsdom's Storage, so tests saw `undefined`.
// Restore jsdom's in-memory Storage for the test environment.
const jsdomWindow = (globalThis as { jsdom?: { window: { localStorage?: Storage } } }).jsdom?.window;
if (jsdomWindow?.localStorage) {
  Object.defineProperty(globalThis, 'localStorage', {
    value: jsdomWindow.localStorage,
    configurable: true,
    writable: true,
  });
}

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  callback: IntersectionObserverCallback;
  options: IntersectionObserverInit | undefined;
  elements: Element[] = [];

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback;
    this.options = options;
    MockIntersectionObserver.instances.push(this);
  }
  observe(el: Element) { this.elements.push(el); }
  unobserve(el: Element) { this.elements = this.elements.filter(e => e !== el); }
  disconnect() { this.elements = []; }
  takeRecords(): IntersectionObserverEntry[] { return []; }
  trigger(isIntersecting: boolean) {
    this.callback(
      this.elements.map(el => ({ isIntersecting, target: el } as IntersectionObserverEntry)),
      this as unknown as IntersectionObserver,
    );
  }
}

beforeEach(() => {
  MockIntersectionObserver.instances = [];
  (globalThis as unknown as Record<string, unknown>).IntersectionObserver =
    MockIntersectionObserver as unknown as typeof IntersectionObserver;
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  (navigator as unknown as { connection?: { saveData?: boolean } }).connection = { saveData: false };
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Flush better-auth's deferred session cleanup before jsdom teardown.
//
// Root cause (Build #206): the real better-auth client registers `storage` /
// `visibilitychange` / `online` listeners on `window` via its session-refresh
// manager, but nanostores defers the atom's unmount destroy by
// STORE_UNMOUNT_DELAY (1000ms). When a test file's last AuthProvider unmount
// lands within ~1s of the file ending, the destroy fires AFTER Vitest tears
// the jsdom environment down — teardown deletes `removeEventListener` (etc.)
// from the vm global, which IS `window` here (`global.window = global`), so
// the cleanup throws `TypeError: target.removeEventListener is not a
// function` as an unhandled error and fails the whole run even though every
// test passed. Files that mock `@/lib/better-auth-client` (the house pattern
// — see context/__tests__/AuthContext.test.tsx and every admin test) never
// create the live client and never hit this; this guard covers the files
// that still render the real AuthProvider.
//
// The guard only waits when a live client was actually created in this file
// (better-auth caches its broadcast channel on
// `globalThis[Symbol.for('better-auth:broadcast-channel')]`), so files that
// never touch auth pay nothing. Fake timers would swallow the wait, so they
// are restored first — restoring also drops pending fake timers, and any
// real pending destroy then fires inside the wait, while the environment is
// still alive.
afterAll(async () => {
  const channelKey = Symbol.for('better-auth:broadcast-channel');
  if (!(globalThis as unknown as Record<symbol, unknown>)[channelKey]) return;
  if (vi.isFakeTimers()) vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve, 1500));
});
