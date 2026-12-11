/**
 * Test helpers for the auth widget tests — no @testing-library in
 * this mirror (it lives in the storefront's devDependencies on the
 * full checkout, not in the partial mirror), so interaction tests
 * drive the DOM directly: React 19 `act` + `createRoot` + native
 * events. These helpers are local to the auth tests.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

export function renderInto(
  element: React.ReactElement,
): { container: HTMLDivElement; unmount: () => void } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root | null = null;
  act(() => {
    root = createRoot(container);
    root.render(element);
  });
  return {
    container,
    unmount: () => {
      act(() => {
        root?.unmount();
      });
      container.remove();
    },
  };
}

/** Set an input's value the way a user typing would (React-tracked). */
export function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

export function click(el: HTMLElement) {
  act(() => {
    el.click();
  });
}

/** Let pending promises / effects settle. */
export async function flush(times = 5) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** Poll until `fn` returns truthy (or time out with a clear error). */
export async function waitFor(fn: () => unknown, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  for (;;) {
    await flush(2);
    if (fn()) return;
    if (Date.now() - started > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
