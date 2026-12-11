import { useEffect, useRef } from 'react';

const CODE_LENGTH = 6;

/**
 * Six-box one-time-code input — the storefront's local version of the
 * tenant admin login's `InputOTP` boxes (login redesign Step 1): six
 * 34px / 3px-radius boxes that auto-advance, move back on Backspace,
 * distribute a pasted code across the boxes, and keep
 * `autoComplete="one-time-code"` on the FIRST box so iOS / Android
 * SMS autofill still works (the whole code lands in box one and is
 * distributed from there). Digits only; anything else is ignored.
 *
 * Controlled: `value` is the joined code (0–6 digits), `onChange`
 * receives the new joined code. The parent owns validation and the
 * submit button state — this component only edits the code.
 */
export function OtpCodeInput({
  value,
  onChange,
  disabled = false,
  autoFocus = false,
  invalid = false,
  ariaLabel = 'Login code',
  id,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Error state: red border + aria-invalid (the parent shows the message). */
  invalid?: boolean;
  ariaLabel?: string;
  id?: string;
}) {
  const inputsRef = useRef<(HTMLInputElement | null)[]>([]);

  function focusBox(index: number) {
    inputsRef.current[index]?.focus();
  }

  useEffect(() => {
    if (autoFocus) focusBox(0);
    // Only on mount — focusing on every render would steal the caret.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleChange(index: number, raw: string) {
    const current = value[index] ?? '';
    const digits = raw.replace(/\D/g, '');
    if (digits.length === 0) {
      // The box was cleared — drop that position.
      if (current) onChange(value.slice(0, index) + value.slice(index + 1));
      return;
    }
    if (digits.length === 1) {
      const next = (value.slice(0, index) + digits + value.slice(index + 1)).slice(
        0,
        CODE_LENGTH,
      );
      onChange(next);
      focusBox(Math.min(index + 1, CODE_LENGTH - 1));
      return;
    }
    // Two or more digits: a paste — or a digit typed over a filled box
    // (the browser appends it, so the raw value holds old + new).
    const overTyped =
      Boolean(current) && digits.length === 2 && digits.includes(current);
    if (overTyped) {
      const typed = digits[0] === current ? digits[1] : digits[0];
      const next = (value.slice(0, index) + typed + value.slice(index + 1)).slice(
        0,
        CODE_LENGTH,
      );
      onChange(next);
      focusBox(Math.min(index + 1, CODE_LENGTH - 1));
      return;
    }
    const next = (value.slice(0, index) + digits).slice(0, CODE_LENGTH);
    onChange(next);
    focusBox(Math.min(index + digits.length, CODE_LENGTH - 1));
  }

  function handleKeyDown(index: number, e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Backspace' && !value[index] && index > 0) {
      // Empty box: move back and clear the previous one.
      e.preventDefault();
      onChange(value.slice(0, index - 1) + value.slice(index));
      focusBox(index - 1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      focusBox(Math.max(index - 1, 0));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      focusBox(Math.min(index + 1, CODE_LENGTH - 1));
    } else if (e.key === 'Delete' && value[index]) {
      e.preventDefault();
      onChange(value.slice(0, index) + value.slice(index + 1));
    }
  }

  function handlePaste(index: number, e: React.ClipboardEvent<HTMLInputElement>) {
    e.preventDefault();
    const text = e.clipboardData.getData('text').replace(/\D/g, '');
    if (!text) return;
    const next = (value.slice(0, index) + text).slice(0, CODE_LENGTH);
    onChange(next);
    focusBox(Math.min(index + text.length, CODE_LENGTH - 1));
  }

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="flex gap-2"
      data-testid={id ? `${id}-otp-input` : undefined}
    >
      {Array.from({ length: CODE_LENGTH }, (_, index) => (
        <input
          key={index}
          ref={(el) => {
            inputsRef.current[index] = el;
          }}
          type="text"
          inputMode="numeric"
          autoComplete={index === 0 ? 'one-time-code' : 'off'}
          aria-label={`${ariaLabel} digit ${index + 1}`}
          aria-invalid={invalid || undefined}
          value={value[index] ?? ''}
          disabled={disabled}
          onChange={(e) => handleChange(index, e.target.value)}
          onKeyDown={(e) => handleKeyDown(index, e)}
          onPaste={(e) => handlePaste(index, e)}
          onFocus={(e) => e.target.select()}
          className={`h-[34px] min-w-0 flex-1 rounded-[3px] border bg-gray-50 text-center text-base font-semibold text-gray-800 outline-none transition-colors hover:border-gray-300 focus:bg-white focus:border-brand-blue focus-visible:ring-2 focus-visible:ring-[color:var(--color-brand-blue)]/40 disabled:cursor-not-allowed disabled:opacity-60 ${
            invalid ? 'border-red-400 bg-red-50/50' : 'border-gray-200'
          }`}
        />
      ))}
    </div>
  );
}
