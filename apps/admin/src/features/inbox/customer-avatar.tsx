import { useEffect, useId, useMemo, useState } from 'react'
import { gravatarUrl } from '@/lib/gravatar'
import { cn, mediaUrl } from '@/lib/utils'

/**
 * Inbox customer avatar (Boss, 2026-12-27).
 *
 * Real provider/Live Chat photo first, Gravatar second when an email
 * is known, then a deterministic varied generated avatar — never a
 * letter disc and never an external avatar service. The generated
 * illustration is self-hosted inline SVG; the same seed produces the
 * same kind/palette/shapes in tenant admin, console and Flutter
 * (shared FNV-1a + mulberry32 spec, golden-tested on each surface).
 * Human-like illustrated bust, deliberately not a human photo.
 */

export interface CustomerAvatarTraits {
  /** 0 short, 1 bun, 2 curly, 3 long, 4 cap, 5 beard, 6 hijab, 7 spiky. */
  style: number
  background: number
  skin: number
  hair: number
  shirt: number
  /** 0 none, 1 glasses, 2 earrings+necklace, 3 star pin. */
  accessory: number
}

export const CUSTOMER_AVATAR_BACKGROUNDS: ReadonlyArray<
  readonly [string, string]
> = [
  ['#BFE3FF', '#5B8CFF'],
  ['#FFE3B3', '#F2A65A'],
  ['#C9F2DF', '#2FBF9B'],
  ['#FFD6E7', '#F2789F'],
  ['#E4DEFF', '#8B7CF6'],
  ['#CFF6FA', '#4FC3D9'],
  ['#FFE8D6', '#E07B39'],
  ['#D9F99D', '#65A30D'],
]

export const CUSTOMER_AVATAR_SKINS = [
  '#FFDFC4',
  '#F1C27D',
  '#E0AC69',
  '#C68642',
  '#8D5524',
  '#5C3836',
] as const

export const CUSTOMER_AVATAR_HAIRS = [
  '#2B2118',
  '#4A2F23',
  '#7A4A21',
  '#B07D4F',
  '#3B3B98',
  '#7C3AED',
] as const

export const CUSTOMER_AVATAR_SHIRTS = [
  '#2563EB',
  '#059669',
  '#D97706',
  '#DB2777',
  '#7C3AED',
  '#0891B2',
  '#DC2626',
  '#4D7C0F',
] as const

/** Shared deterministic trait derivation (web + console + Flutter). */
export function customerAvatarTraits(seed: string): CustomerAvatarTraits {
  const bytes = new TextEncoder().encode(seed || 'customer')
  let hash = 2166136261
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 16777619)
  }
  let state = hash >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = (count: number) => Math.floor(next() * count)
  return {
    style: pick(8),
    background: pick(CUSTOMER_AVATAR_BACKGROUNDS.length),
    skin: pick(CUSTOMER_AVATAR_SKINS.length),
    hair: pick(CUSTOMER_AVATAR_HAIRS.length),
    shirt: pick(CUSTOMER_AVATAR_SHIRTS.length),
    accessory: pick(4),
  }
}

function HairBehind({
  style,
  hair,
  shirt,
}: {
  style: number
  hair: string
  shirt: string
}) {
  if (style === 3) {
    return (
      <path
        d='M28 78 V42 C28 24 36 14 48 14 C60 14 68 24 68 42 V78 C61 72 58 64 58 52 H38 C38 64 35 72 28 78 Z'
        fill={hair}
      />
    )
  }
  if (style === 6) {
    return (
      <>
        <path
          d='M48 8 C32 8 24 22 24 40 C24 58 30 74 38 84 H58 C66 74 72 58 72 40 C72 22 64 8 48 8 Z'
          fill={hair}
        />
        <path
          d='M30 82 C38 74 58 74 66 82 L70 96 H26 Z'
          fill={hair}
          opacity='0.88'
        />
        <circle cx='48' cy='16' r='3' fill={shirt} />
      </>
    )
  }
  return null
}

function HairFront({
  style,
  hair,
  shirt,
}: {
  style: number
  hair: string
  shirt: string
}) {
  switch (style) {
    case 0:
      return (
        <path
          d='M30 40 C29 24 37 16 48 16 C59 16 67 24 66 40 C60 30 55 28 48 28 C41 28 36 30 30 40 Z'
          fill={hair}
        />
      )
    case 1:
      return (
        <>
          <circle cx='48' cy='13' r='9' fill={hair} />
          <path
            d='M30 40 C30 25 38 17 48 17 C58 17 66 25 66 40 C60 31 55 29 48 29 C41 29 36 31 30 40 Z'
            fill={hair}
          />
        </>
      )
    case 2:
      return (
        <g fill={hair}>
          <circle cx='33' cy='30' r='9' />
          <circle cx='42' cy='21' r='10' />
          <circle cx='54' cy='21' r='10' />
          <circle cx='63' cy='30' r='9' />
          <circle cx='48' cy='27' r='10' />
        </g>
      )
    case 3:
      return (
        <path
          d='M31 38 C32 24 39 17 48 17 C57 17 64 24 65 38 C59 29 54 27 48 27 C42 27 37 29 31 38 Z'
          fill={hair}
        />
      )
    case 4:
      return (
        <>
          <path
            d='M29 36 C31 22 39 15 48 15 C57 15 65 22 67 36 Z'
            fill={shirt}
          />
          <path
            d='M24 38 C36 33 60 33 72 38 C68 43 58 45 48 45 C38 45 28 43 24 38 Z'
            fill={hair}
          />
          <circle cx='48' cy='15' r='3.5' fill={hair} />
        </>
      )
    case 5:
      return (
        <path
          d='M31 46 C31 62 38 72 48 72 C58 72 65 62 65 46 C62 58 56 63 48 63 C40 63 34 58 31 46 Z'
          fill={hair}
        />
      )
    case 6:
      return (
        <path
          d='M33 42 C34 27 40 20 48 20 C56 20 62 27 63 42'
          fill='none'
          stroke={shirt}
          strokeWidth='3'
          strokeLinecap='round'
        />
      )
    case 7:
      return (
        <polygon
          points='30,40 34,20 41,31 46,12 52,29 58,14 62,30 67,22 66,40 58,31 48,29 38,31'
          fill={hair}
        />
      )
    default:
      return null
  }
}

export function GeneratedCustomerAvatar({
  seed,
  className,
}: {
  seed: string
  className?: string
}) {
  const traits = customerAvatarTraits(seed)
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const gradientId = `customer-avatar-${rawId}`
  const [bgFrom, bgTo] =
    CUSTOMER_AVATAR_BACKGROUNDS[traits.background] ??
    CUSTOMER_AVATAR_BACKGROUNDS[0]
  const skin = CUSTOMER_AVATAR_SKINS[traits.skin] ?? '#E0AC69'
  const hair = CUSTOMER_AVATAR_HAIRS[traits.hair] ?? '#2B2118'
  const shirt = CUSTOMER_AVATAR_SHIRTS[traits.shirt] ?? '#2563EB'
  return (
    <svg
      viewBox='0 0 96 96'
      className={className}
      aria-hidden='true'
      focusable='false'
      data-customer-avatar-style={traits.style}
    >
      <defs>
        <linearGradient id={gradientId} x1='0' y1='0' x2='1' y2='1'>
          <stop offset='0%' stopColor={bgFrom} />
          <stop offset='100%' stopColor={bgTo} />
        </linearGradient>
      </defs>
      <rect width='96' height='96' fill={`url(#${gradientId})`} />
      <circle cx='16' cy='18' r='10' fill='#FFFFFF' opacity='0.22' />
      <circle cx='82' cy='28' r='14' fill='#FFFFFF' opacity='0.16' />
      <circle cx='78' cy='78' r='8' fill='#FFFFFF' opacity='0.18' />
      <HairBehind style={traits.style} hair={hair} shirt={shirt} />
      {/* Shoulders / shirt */}
      <path d='M12 96 C16 77 31 68 48 68 C65 68 80 77 84 96 Z' fill={shirt} />
      <path
        d='M39 69 L48 80 L57 69 C53 67 43 67 39 69 Z'
        fill='#FFFFFF'
        opacity='0.9'
      />
      {/* Neck + ears + face */}
      <rect x='42' y='56' width='12' height='15' rx='5' fill={skin} />
      <circle cx='30' cy='44' r='5' fill={skin} />
      <circle cx='66' cy='44' r='5' fill={skin} />
      <ellipse cx='48' cy='43' rx='18' ry='21' fill={skin} />
      <HairFront style={traits.style} hair={hair} shirt={shirt} />
      {/* Face */}
      <path
        d='M36 40 Q40 37 44 40'
        fill='none'
        stroke={hair}
        strokeWidth='2.4'
        strokeLinecap='round'
      />
      <path
        d='M52 40 Q56 37 60 40'
        fill='none'
        stroke={hair}
        strokeWidth='2.4'
        strokeLinecap='round'
      />
      <circle cx='40' cy='45' r='2.2' fill='#241A12' />
      <circle cx='56' cy='45' r='2.2' fill='#241A12' />
      <path
        d='M48 46 L46.5 52 Q48 53.5 50 52.5'
        fill='none'
        stroke='#00000033'
        strokeWidth='1.8'
        strokeLinecap='round'
      />
      <path
        d='M41 57 Q48 63 55 57'
        fill='none'
        stroke='#7C2D12'
        strokeWidth='2.6'
        strokeLinecap='round'
      />
      <circle cx='35' cy='53' r='3.4' fill='#FB7185' opacity='0.45' />
      <circle cx='61' cy='53' r='3.4' fill='#FB7185' opacity='0.45' />
      {traits.accessory === 1 && (
        <g fill='none' stroke='#1F2937' strokeWidth='2.4'>
          <circle cx='40' cy='45' r='7' />
          <circle cx='56' cy='45' r='7' />
          <path d='M47 45 H49' />
        </g>
      )}
      {traits.accessory === 2 && (
        <>
          <circle cx='30' cy='51' r='2.6' fill='#FACC15' />
          <circle cx='66' cy='51' r='2.6' fill='#FACC15' />
          <path
            d='M39 70 Q48 79 57 70'
            fill='none'
            stroke='#FACC15'
            strokeWidth='2.4'
            strokeLinecap='round'
          />
        </>
      )}
      {traits.accessory === 3 && (
        <polygon
          points='63,76 65.2,81 70.5,81.3 66.4,84.6 67.7,89.7 63,86.8 58.3,89.7 59.6,84.6 55.5,81.3 60.8,81'
          fill='#FDE68A'
          stroke='#D97706'
          strokeWidth='1'
        />
      )}
    </svg>
  )
}

export function CustomerAvatar({
  name,
  profilePictureUrl,
  avatarSeed,
  email,
  className,
}: {
  name?: string | null
  profilePictureUrl?: string | null
  avatarSeed?: string | null
  email?: string | null
  className?: string
}) {
  const sources = useMemo(() => {
    const list: string[] = []
    if (profilePictureUrl) list.push(mediaUrl(profilePictureUrl))
    const gravatar = gravatarUrl(email, 96)
    if (gravatar && gravatar !== profilePictureUrl) list.push(gravatar)
    return list
  }, [profilePictureUrl, email])
  const [index, setIndex] = useState(0)
  useEffect(() => {
    setIndex(0)
  }, [profilePictureUrl, email])
  const src = sources[index]
  const seed = avatarSeed || name || 'customer'
  return (
    <span
      className={cn(
        'inline-flex shrink-0 overflow-hidden rounded-full bg-muted',
        className
      )}
      aria-hidden='true'
      title={name ?? undefined}
    >
      {src ? (
        <img
          src={src}
          alt=''
          className='size-full object-cover'
          loading='lazy'
          referrerPolicy='no-referrer'
          onError={() => setIndex((current) => current + 1)}
        />
      ) : (
        <GeneratedCustomerAvatar seed={seed} className='size-full' />
      )}
    </span>
  )
}
