/** Real platform brand marks (lucide dropped brand icons).
 * Small inline SVGs, currentColor, sized by className like lucide. */
type IconProps = { className?: string }
const base = (path: React.ReactNode) =>
  function BrandIcon({ className }: IconProps) {
    return (
      <svg viewBox='0 0 24 24' fill='currentColor' className={className} aria-hidden>
        {path}
      </svg>
    )
  }
/** Messenger: speech bubble with lightning bolt. */
export const MessengerIcon = base(
  <path d='M12 2C6.36 2 2 6.13 2 11.7c0 2.91 1.19 5.44 3.14 7.17V22l3.28-1.8c1.08.3 2.27.46 3.58.46 5.64 0 10-4.13 10-9.7S17.64 2 12 2Zm1.07 13.46-2.55-2.72-4.98 2.72 5.48-5.82 2.61 2.72 4.92-2.72-5.48 5.82Z' />,
)
/** Instagram: rounded square, lens circle, dot. */
export const InstagramIcon = base(
  <path d='M12 2.16c3.2 0 3.58.01 4.85.07 3.25.15 4.77 1.69 4.92 4.92.06 1.27.07 1.65.07 4.85s-.01 3.58-.07 4.85c-.15 3.23-1.66 4.77-4.92 4.92-1.27.06-1.64.07-4.85.07s-3.58-.01-4.85-.07c-3.26-.15-4.77-1.7-4.92-4.92C2.17 15.58 2.16 15.2 2.16 12s.01-3.58.07-4.85C2.38 3.92 3.9 2.38 7.15 2.23 8.42 2.17 8.8 2.16 12 2.16ZM12 0C8.74 0 8.33.01 7.05.07 2.7.27.27 2.69.07 7.05.01 8.33 0 8.74 0 12s.01 3.67.07 4.95c.2 4.36 2.62 6.78 6.98 6.98C8.33 23.99 8.74 24 12 24s3.67-.01 4.95-.07c4.35-.2 6.78-2.62 6.98-6.98.06-1.28.07-1.69.07-4.95s-.01-3.67-.07-4.95C23.73 2.7 21.31.27 16.95.07 15.67.01 15.26 0 12 0Zm0 5.84A6.16 6.16 0 1 0 18.16 12 6.16 6.16 0 0 0 12 5.84Zm0 10.15A4 4 0 1 1 16 12a4 4 0 0 1-4 3.99Zm7.85-10.4a1.44 1.44 0 1 1-2.88 0 1.44 1.44 0 0 1 2.88 0Z' />,
)
/** WhatsApp: phone handset in speech bubble. */
export const WhatsAppIcon = base(
  <path d='M17.47 14.38c-.3-.15-1.76-.87-2.03-.97-.27-.1-.47-.15-.67.15-.2.3-.77.96-.94 1.16-.17.2-.35.22-.64.07-.3-.15-1.25-.46-2.39-1.47-.88-.79-1.47-1.76-1.65-2.06-.17-.3-.02-.46.13-.6.14-.14.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.02-.52-.08-.15-.67-1.62-.92-2.22-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.8.37-.27.3-1.04 1.02-1.04 2.5 0 1.47 1.07 2.89 1.22 3.09.15.2 2.11 3.22 5.1 4.51.71.31 1.27.49 1.7.63.72.23 1.37.2 1.88.12.58-.09 1.76-.72 2.01-1.41.25-.7.25-1.29.17-1.42-.07-.13-.27-.2-.57-.35ZM12.05 21.79h-.01a9.87 9.87 0 0 1-5.03-1.38l-.36-.21-3.74.98 1-3.65-.24-.37a9.86 9.86 0 1 1 8.38 4.63Zm0-21.79C5.5 0 .16 5.34.16 11.9c0 2.1.55 4.14 1.59 5.95L.06 24l6.3-1.65a11.9 11.9 0 0 0 5.68 1.45h.01c6.55 0 11.89-5.34 11.89-11.9C23.94 5.35 18.6 0 12.05 0Z' />,
)
/** TikTok: musical note mark. */
export const TikTokIcon = base(
  <path d='M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64 2.93 2.93 0 0 1 .88.13V9.4a6.84 6.84 0 0 0-1-.05A6.33 6.33 0 0 0 5 20.1a6.34 6.34 0 0 0 10.86-4.43v-7a8.16 8.16 0 0 0 4.77 1.52v-3.4a4.85 4.85 0 0 1-1-.1Z' />,
)

/** Brand identity per channel: real logo colour so a config box /
 * badge is recognised at a glance, no reading needed. */
export const CHANNEL_BRAND: Record<string, { color: string; gradient: string }> = {
  MESSENGER: { color: '#0084FF', gradient: 'linear-gradient(135deg,#00B2FF,#006AFF 45%,#A033FF 75%,#FF5280)' },
  INSTAGRAM: { color: '#D62976', gradient: 'linear-gradient(45deg,#FEDA75,#FA7E1E 30%,#D62976 55%,#962FBF 80%,#4F5BD5)' },
  WHATSAPP: { color: '#128C7E', gradient: 'linear-gradient(135deg,#25D366,#128C7E)' },
  TIKTOK: { color: '#000000', gradient: 'linear-gradient(135deg,#25F4EE,#000000 45%,#FE2C55)' },
  WEBSITE: { color: '#2563EB', gradient: 'linear-gradient(135deg,#3B82F6,#1D4ED8)' },
}
export const CHANNEL_ICON_COMPONENTS: Record<string, (p: IconProps) => React.ReactNode> = {
  MESSENGER: MessengerIcon, INSTAGRAM: InstagramIcon, WHATSAPP: WhatsAppIcon, TIKTOK: TikTokIcon,
}
