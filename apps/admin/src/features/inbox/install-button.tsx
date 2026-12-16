import { useEffect } from 'react'
import { Download } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  INBOX_MANIFEST_HREF,
  swapManifestHref,
  usePwaInstall,
} from '@/lib/pwa'

/**
 * While the inbox workspace is mounted, the shell presents the Inbox
 * PWA identity (own manifest/id/scope) instead of the admin one, so
 * installing from here installs "… Inbox" opening straight into the
 * inbox. Restores the admin manifest on the way out. A direct load of
 * an inbox route already starts on the inbox manifest (index.html).
 */
export function useInboxPwaManifest() {
  useEffect(() => swapManifestHref(INBOX_MANIFEST_HREF, 'Inbox'), [])
}

/**
 * Compact install affordance for the inbox workspace. Hidden once the
 * app is installed/standalone. With a captured beforeinstallprompt for
 * the inbox manifest it triggers the native prompt; otherwise it
 * explains the manual route (iOS Share sheet / browser menu) instead
 * of disappearing.
 */
export function InboxInstallButton() {
  const { canPrompt, showIosGuidance, installed, promptInstall } =
    usePwaInstall(INBOX_MANIFEST_HREF)

  if (installed) return null

  return (
    <Button
      type='button'
      size='sm'
      variant='outline'
      className='h-7 shrink-0 rounded px-2 text-[11px]'
      aria-label='Install Inbox app'
      title='Install Inbox app'
      onClick={() => {
        if (canPrompt) {
          void promptInstall()
        } else if (showIosGuidance) {
          toast.info(
            'Tap Share, then Add to Home Screen to install the Inbox app.',
          )
        } else {
          toast.info(
            'Open the browser menu and choose Install app (or Add to Home Screen) to install the Inbox app.',
          )
        }
      }}
    >
      <Download className='size-3.5' aria-hidden />
      <span className='hidden min-[420px]:inline'>Install</span>
    </Button>
  )
}
