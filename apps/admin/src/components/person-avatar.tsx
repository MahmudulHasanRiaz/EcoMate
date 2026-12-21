import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { gravatarUrl } from '@/lib/gravatar'

/**
 * The one person avatar for tenant admin.
 *
 * Fallback chain everywhere a person is shown: manually uploaded /
 * custom photo first, Gravatar (by email, `d=404`) second, initials
 * last. Callers pass whatever they have — name, email and/or a custom
 * image URL — and never hand-roll Avatar + AvatarFallback again, so
 * the Gravatar step cannot be forgotten on a new surface.
 */

function initialsOf(name?: string | null, email?: string | null): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length > 0) {
    const first = parts[0]?.charAt(0) ?? ''
    const last = parts.length > 1 ? (parts[parts.length - 1]?.charAt(0) ?? '') : ''
    return (first + last).toUpperCase()
  }
  const local = (email ?? '').trim().charAt(0)
  return local ? local.toUpperCase() : '?'
}

export function PersonAvatar({
  name,
  email,
  imageUrl,
  className,
  fallbackClassName,
  fallback,
  gravatarSize = 72,
}: {
  name?: string | null
  email?: string | null
  /** Custom/uploaded photo URL; null/undefined = no custom photo. */
  imageUrl?: string | null
  className?: string
  fallbackClassName?: string
  /** Overrides the initials fallback (e.g. an icon). */
  fallback?: ReactNode
  gravatarSize?: number
}) {
  const sources = useMemo(() => {
    const list: string[] = []
    if (imageUrl) list.push(imageUrl)
    const gravatar = gravatarUrl(email, gravatarSize)
    if (gravatar && gravatar !== imageUrl) list.push(gravatar)
    return list
  }, [imageUrl, email, gravatarSize])

  const [index, setIndex] = useState(0)
  // A new person/photo/email retries from the custom photo.
  useEffect(() => {
    setIndex(0)
  }, [imageUrl, email])

  const src = sources[index]
  return (
    <Avatar className={className}>
      {src && (
        <AvatarImage
          src={src}
          alt={name ?? ''}
          onLoadingStatusChange={(status) => {
            if (status === 'error') setIndex((i) => i + 1)
          }}
        />
      )}
      <AvatarFallback className={fallbackClassName}>
        {fallback ?? initialsOf(name, email)}
      </AvatarFallback>
    </Avatar>
  )
}
