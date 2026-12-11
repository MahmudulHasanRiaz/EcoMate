import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { renderToString } from 'react-dom/server';
import { act } from 'react';
import { OtpCodeInput } from '../OtpCodeInput';
import { renderInto, setInputValue, click } from './test-utils';

function Harness({
  initial = '',
  onChangeSpy,
}: {
  initial?: string;
  onChangeSpy?: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <OtpCodeInput
      value={value}
      onChange={(next) => {
        setValue(next);
        onChangeSpy?.(next);
      }}
    />
  );
}

function boxes(container: HTMLElement): HTMLInputElement[] {
  return Array.from(container.querySelectorAll('input'));
}

function typeDigit(input: HTMLInputElement, digit: string) {
  // Typing into a box: the browser appends the digit to the box value.
  setInputValue(input, `${input.value}${digit}`);
}

function pressKey(input: HTMLInputElement, key: string) {
  act(() => {
    input.dispatchEvent(
      new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

function paste(input: HTMLInputElement, text: string) {
  act(() => {
    const event = new window.Event('paste', { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { getData: (type: string) => string };
    };
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: () => text },
    });
    input.dispatchEvent(event);
  });
}

describe('OtpCodeInput', () => {
  it('renders six 34px boxes; only the first carries autoComplete=one-time-code', () => {
    const html = renderToString(<OtpCodeInput value="" onChange={() => {}} />);
    const inputs = html.match(/<input/g) ?? [];
    expect(inputs).toHaveLength(6);
    expect(html).toContain('h-[34px]');
    expect(html).toContain('rounded-[3px]');
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html.match(/autoComplete="one-time-code"/g)).toHaveLength(1);
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain('role="group"');
  });

  it('shows the value across the boxes and marks invalid state', () => {
    const html = renderToString(
      <OtpCodeInput value="12" onChange={() => {}} invalid />,
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('border-red-400');
    const values = [...html.matchAll(/value="([^"]*)"/g)].map((m) => m[1]);
    expect(values).toEqual(['1', '2', '', '', '', '']);
  });

  it('typing digits advances focus and builds the joined code', () => {
    const spy = vi.fn();
    const { container, unmount } = renderInto(<Harness onChangeSpy={spy} />);
    const [b0, b1] = boxes(container);
    typeDigit(b0, '1');
    expect(spy).toHaveBeenLastCalledWith('1');
    expect(document.activeElement).toBe(b1);
    typeDigit(b1, '2');
    expect(spy).toHaveBeenLastCalledWith('12');
    expect(boxes(container).map((b) => b.value)).toEqual(['1', '2', '', '', '', '']);
    unmount();
  });

  it('ignores non-digit input', () => {
    const spy = vi.fn();
    const { container, unmount } = renderInto(<Harness onChangeSpy={spy} />);
    const [b0] = boxes(container);
    typeDigit(b0, 'a');
    expect(spy).not.toHaveBeenCalled();
    expect(b0.value).toBe('');
    unmount();
  });

  it('Backspace on an empty box moves back and clears the previous digit', () => {
    const spy = vi.fn();
    const { container, unmount } = renderInto(
      <Harness initial="12" onChangeSpy={spy} />,
    );
    const all = boxes(container);
    act(() => {
      all[2].focus();
    });
    pressKey(all[2], 'Backspace');
    expect(spy).toHaveBeenLastCalledWith('1');
    expect(document.activeElement).toBe(all[1]);
    unmount();
  });

  it('pasting a full code distributes it across the boxes', () => {
    const spy = vi.fn();
    const { container, unmount } = renderInto(<Harness onChangeSpy={spy} />);
    const [b0] = boxes(container);
    paste(b0, '123456');
    expect(spy).toHaveBeenLastCalledWith('123456');
    expect(boxes(container).map((b) => b.value)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
    ]);
    unmount();
  });

  it('pasting strips non-digits and caps at six', () => {
    const spy = vi.fn();
    const { container, unmount } = renderInto(<Harness onChangeSpy={spy} />);
    const [b0] = boxes(container);
    paste(b0, '12-34 5678');
    expect(spy).toHaveBeenLastCalledWith('123456');
    unmount();
  });

  it('arrow keys move focus between boxes', () => {
    const { container, unmount } = renderInto(<Harness initial="12" />);
    const all = boxes(container);
    act(() => {
      all[0].focus();
    });
    pressKey(all[0], 'ArrowRight');
    expect(document.activeElement).toBe(all[1]);
    pressKey(all[1], 'ArrowLeft');
    expect(document.activeElement).toBe(all[0]);
    unmount();
  });

  it('typing over a filled box replaces that digit (no shift)', () => {
    const spy = vi.fn();
    const { container, unmount } = renderInto(
      <Harness initial="12" onChangeSpy={spy} />,
    );
    const all = boxes(container);
    act(() => {
      all[0].focus();
    });
    // Focus selects the digit; typing replaces it with a single digit.
    typeDigit(all[0], '9');
    expect(spy).toHaveBeenLastCalledWith('92');
    unmount();
  });
});

describe('OtpCodeInput (test-utils sanity)', () => {
  it('click helper works', () => {
    const spy = vi.fn();
    const { container, unmount } = renderInto(
      <button type="button" onClick={spy}>
        hi
      </button>,
    );
    click(container.querySelector('button')!);
    expect(spy).toHaveBeenCalledTimes(1);
    unmount();
  });
});
