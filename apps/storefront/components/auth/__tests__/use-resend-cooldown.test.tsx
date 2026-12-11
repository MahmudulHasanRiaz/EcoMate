import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState, act } from 'react';
import { useResendCooldown } from '../use-resend-cooldown';
import { renderInto, click } from './test-utils';

function Harness({ seconds = 30 }: { seconds?: number }) {
  const { remaining, start } = useResendCooldown(seconds);
  const [sent, setSent] = useState(0);
  return (
    <div>
      <span data-testid="remaining">{remaining}</span>
      <button
        type="button"
        onClick={() => {
          start();
          setSent((n) => n + 1);
        }}
      >
        Send
      </button>
      <span data-testid="sent">{sent}</span>
    </div>
  );
}

describe('useResendCooldown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts at 0, counts down once started, and reaches 0 again', () => {
    const { container, unmount } = renderInto(<Harness seconds={3} />);
    const remaining = () =>
      container.querySelector('[data-testid="remaining"]')?.textContent;
    expect(remaining()).toBe('0');
    click(container.querySelector('button')!);
    expect(remaining()).toBe('3');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(remaining()).toBe('2');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(remaining()).toBe('0');
    unmount();
  });

  it('restarting the cooldown resets it to the full wait', () => {
    const { container, unmount } = renderInto(<Harness seconds={5} />);
    const remaining = () =>
      container.querySelector('[data-testid="remaining"]')?.textContent;
    click(container.querySelector('button')!);
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(remaining()).toBe('1');
    click(container.querySelector('button')!);
    expect(remaining()).toBe('5');
    unmount();
  });
});
