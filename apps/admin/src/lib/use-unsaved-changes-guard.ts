import { useBlocker } from '@tanstack/react-router'

/**
 * Warn before leaving a settings/form page with unsaved edits —
 * in-app navigation (router blocker) and tab close/reload
 * (beforeunload). Returns the blocker so the page can render a
 * confirm dialog; pages without one still get the browser prompt
 * on unload and a blocked navigation they can proceed/reset.
 */
export function useUnsavedChangesGuard(isDirty: boolean) {
  return useBlocker({
    shouldBlockFn: () => isDirty,
    enableBeforeUnload: true,
    withResolver: true,
  })
}
