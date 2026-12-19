import { useMemo, useState } from 'react'

const PLACEHOLDER_DATA_URI =
  'data:image/svg+xml;charset=UTF-8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400">
      <rect width="400" height="400" fill="#f0f4ff"/>
      <g transform="translate(200,160)">
        <rect x="-24" y="-18" width="48" height="36" rx="4" fill="#93c5fd" opacity="0.5"/>
        <circle cx="8" cy="-4" r="8" fill="#93c5fd" opacity="0.5"/>
        <rect x="-20" y="6" width="40" height="20" rx="2" fill="#93c5fd" opacity="0.5"/>
      </g>
      <text x="200" y="230" font-family="system-ui,sans-serif" font-size="14" fill="#3b82f6" text-anchor="middle" font-weight="500">
        No Image
      </text>
    </svg>`
  )

interface SafeImageProps extends Omit<
  React.ImgHTMLAttributes<HTMLImageElement>,
  'src'
> {
  src?: string | null
  thumbWidth?: number
  thumbHeight?: number
  variant?: 'thumbnail' | 'small' | 'medium'
  /** Values are path strings; legacy rows may carry { url|path|src|key } objects. */
  derivativeManifest?: Record<string, unknown> | null
  blurUrl?: string | null
  /** Used when the primary src fails to load (e.g. broken/404 variant image). */
  fallbackSrc?: string | null
}

/** Extract a usable URL string from a manifest value (string or legacy object). */
function manifestEntry(value: unknown): string | null {
  if (typeof value === 'string') return value || null
  if (value && typeof value === 'object') {
    const raw =
      (value as Record<string, unknown>).url ??
      (value as Record<string, unknown>).path ??
      (value as Record<string, unknown>).src ??
      (value as Record<string, unknown>).key
    return typeof raw === 'string' && raw ? raw : null
  }
  return null
}

function resizeUrl(
  src: string,
  thumbWidth?: number,
  thumbHeight?: number
): string | null {
  if (src.startsWith('http')) return src
  if (!src.startsWith('/uploads/')) return src

  // Always relative: the vite dev proxy and production Caddy both route
  // /api to the backend with the tenant Host preserved. An absolute
  // localhost:4000 URL drops the tenant host, so the backend 403s the
  // resize (and Chrome ORB-blocks the cross-origin JSON error).
  const base = '/api/images/resize'
  const params = new URLSearchParams()
  params.set('path', src)
  if (thumbWidth) params.set('w', String(thumbWidth))
  if (thumbHeight) params.set('h', String(thumbHeight))
  return `${base}?${params.toString()}`
}

export function SafeImage({
  src,
  alt,
  className,
  thumbWidth,
  thumbHeight,
  variant,
  derivativeManifest,
  blurUrl,
  fallbackSrc,
  onError,
  ...props
}: SafeImageProps) {
  // Ordered chain of URLs to try, from most-desired to least: resized primary
  // -> original primary -> resized fallback -> original fallback -> placeholder.
  const attempts = useMemo(() => {
    const chain: string[] = []
    const push = (
      candidate: string | null | undefined,
      applyManifest: boolean
    ) => {
      if (!candidate) return
      const derivative = applyManifest && variant ? manifestEntry(derivativeManifest?.[variant]) : null
      if (derivative) {
        if (!chain.includes(derivative)) {
          chain.push(derivative)
        }
        if (!chain.includes(candidate)) chain.push(candidate)
        return
      }
      if (thumbWidth || thumbHeight) {
        const resized = resizeUrl(candidate, thumbWidth, thumbHeight)
        if (resized && !chain.includes(resized)) chain.push(resized)
        if (!chain.includes(candidate)) chain.push(candidate)
        return
      }
      if (!chain.includes(candidate)) chain.push(candidate)
    }
    push(src, true)
    push(fallbackSrc, false)
    return chain
  }, [src, fallbackSrc, thumbWidth, thumbHeight, variant, derivativeManifest])

  // Keying the stateful render on the attempt-chain signature makes React
  // remount it whenever the source changes, resetting the fallback attempt.
  return (
    <SafeImageContent
      key={`${attempts.join('\u0000')}\u0001${typeof blurUrl === 'string' ? blurUrl : ''}`}
      attempts={attempts}
      alt={alt}
      className={className}
      blurUrl={blurUrl}
      onError={onError}
      {...props}
    />
  )
}

interface SafeImageContentProps extends Omit<
  React.ImgHTMLAttributes<HTMLImageElement>,
  'src'
> {
  attempts: string[]
  alt?: string
  className?: string
  blurUrl?: string | null
  onError?: React.ReactEventHandler<HTMLImageElement>
}

function SafeImageContent({
  attempts,
  alt,
  className,
  blurUrl,
  onError,
  ...props
}: SafeImageContentProps) {
  const [attempt, setAttempt] = useState(0)
  const [blurFailed, setBlurFailed] = useState(false)

  const activeSrc = attempts[attempt] ?? null
  const showPlaceholder = !activeSrc

  if (showPlaceholder) {
    // The blur image is itself a network/data URL that can be broken; without
    // an onError here the browser's broken-image icon shows instead of the
    // placeholder. Fall through to the inline placeholder on error.
    const blur = !blurFailed && typeof blurUrl === 'string' && blurUrl ? blurUrl : null
    return (
      <img loading='lazy'
        src={blur || PLACEHOLDER_DATA_URI}
        alt={alt || ''}
        className={className}
        onError={(event) => {
          onError?.(event)
          if (blur) setBlurFailed(true)
        }}
        {...props}
      />
    )
  }

  return (
    <img loading='lazy'
      src={activeSrc}
      alt={alt || ''}
      className={className}
      onError={(event) => {
        onError?.(event)
        if (attempt < attempts.length - 1) {
          setAttempt((a) => a + 1)
        } else {
          setAttempt(attempts.length)
        }
      }}
      {...props}
    />
  )
}
