"use client";
import { forwardRef, useEffect, useRef, type TextareaHTMLAttributes } from "react";

/**
 * Address textarea for every checkout surface (website templates,
 * landing templates): grows with its content while typing/pasting and
 * on prefill, and keeps the native vertical resize handle so the
 * shopper can also drag it taller/shorter by hand. A manual height is
 * remembered and never shrunk by auto-grow; content taller than the
 * manual height still grows past it so nothing stays hidden.
 */
export const AutoGrowTextarea = forwardRef<
  HTMLTextAreaElement,
  TextareaHTMLAttributes<HTMLTextAreaElement>
>(function AutoGrowTextarea({ style, onInput, onPointerUp, value, ...props }, ref) {
  const inner = useRef<HTMLTextAreaElement | null>(null);
  const manualHeight = useRef(0);

  const grow = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = `${Math.max(el.scrollHeight, manualHeight.current)}px`;
  };

  useEffect(() => {
    if (inner.current) grow(inner.current);
    // Prefilled/saved address (and controlled value changes) grow too.
  }, [value]);

  return (
    <textarea
      {...props}
      value={value}
      ref={(el) => {
        inner.current = el;
        if (typeof ref === "function") ref(el);
        else if (ref) (ref as any).current = el;
      }}
      style={{ resize: "vertical", ...style }}
      onInput={(e) => {
        grow(e.currentTarget);
        onInput?.(e);
      }}
      onPointerUp={(e) => {
        // Dragging the resize handle ends here: remember that height.
        manualHeight.current = e.currentTarget.offsetHeight;
        onPointerUp?.(e);
      }}
    />
  );
});
