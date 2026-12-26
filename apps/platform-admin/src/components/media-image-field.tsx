import { useRef, useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { resolveAbsoluteMediaUrl, type MediaKind } from '../lib/media';
import { MediaPicker } from './media-picker';
import { InfoTooltip } from './ui';

/**
 * MediaImageField — the ONLY way an image is configured in the
 * console (payment QR, branding logo/favicon, landing/client/courier
 * logos, thumbnails…). Preview in place + Choose/Change + Clear.
 *
 * There is deliberately NO raw URL input: the value is set by picking
 * from the media gallery, uploading a local file, or importing a
 * public URL — all inside the MediaPicker, which stores the file in
 * the library and returns the asset. The field stores the asset's
 * ABSOLUTE content URL (consumers render from other origins).
 * Legacy values (an old pasted URL or a data: upload) still preview
 * and can be cleared/replaced; they are never shown as editable text.
 */
export interface MediaImageFieldProps {
  /** Current stored image URL ('' / null = none). */
  value: string | null | undefined;
  onChange: (url: string) => void;
  /** Field label shown above the preview (omit when the caller labels it). */
  label?: string;
  /** Picker dialog title. */
  title?: string;
  kinds?: MediaKind[];
  mimes?: string[];
  folder?: string;
  disabled?: boolean;
  /** Preview box size: 'sm' 32px · 'md' 48px · 'lg' 96px (QR). */
  previewSize?: 'sm' | 'md' | 'lg';
  /** Empty-state hint under the buttons. */
  hint?: string;
}

export function MediaImageField({
  value,
  onChange,
  label,
  title,
  kinds = ['image'],
  mimes,
  folder,
  disabled = false,
  previewSize = 'md',
  hint,
}: MediaImageFieldProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const url = value?.trim() ? value : '';
  // Picking/clearing is a button click, not a native input event, so
  // dirty-tracking shells (Settings) would miss the edit. Announce it
  // as a bubbling input event from the field root.
  const emitChange = (next: string) => {
    onChange(next);
    rootRef.current?.dispatchEvent(new Event('input', { bubbles: true }));
  };
  return (
    <div className="media-image-field" ref={rootRef}>
      {label ? <span className="media-image-field-label">{label}</span> : null}
      <div className="media-image-field-row">
        {url ? (
          <img
            className={`media-image-field-preview media-image-field-preview--${previewSize}`}
            src={url}
            alt={label ? `${label} preview` : 'Image preview'}
          />
        ) : (
          <span
            className={`media-image-field-preview media-image-field-preview--${previewSize} media-image-field-preview--empty`}
            aria-hidden="true"
          >
            <ImageIcon size={previewSize === 'lg' ? 28 : 18} strokeWidth={1.5} />
          </span>
        )}
        <span className="media-image-field-actions">
          <button
            type="button"
            className="button button--sm"
            disabled={disabled}
            onClick={() => setPickerOpen(true)}
          >
            {url ? 'Change image' : 'Choose image'}
          </button>
          {url ? (
            <button
              type="button"
              className="button button--sm button--ghost"
              disabled={disabled}
              onClick={() => emitChange('')}
            >
              Clear
            </button>
          ) : null}
          {hint ? <InfoTooltip text={hint} /> : null}
        </span>
      </div>
      <MediaPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={(asset) => {
          emitChange(resolveAbsoluteMediaUrl(asset.contentUrl));
          setPickerOpen(false);
        }}
        kinds={kinds}
        mimes={mimes}
        title={title ?? (label ? `Choose ${label.toLowerCase()}` : 'Choose an image')}
        folder={folder}
      />
    </div>
  );
}
