/**
 * Build stamp (§1-43 P0): which admin bundle is actually running must be
 * answerable from the live page, not guessed from deploy state. Vite
 * injects __ADMIN_BUILD__ at build time (vite.config.ts `define`): the
 * commit SHA when CI/Docker passes one (VITE_BUILD_SHA / GITHUB_SHA /
 * BUILD_SHA), else 'dev', plus the build timestamp. applyBuildStamp()
 * publishes it on <html data-build>, a <meta name="build"> and
 * window.__ECOMATE_ADMIN_BUILD__ so support can read it in one look.
 */
export interface AdminBuild {
  sha: string
  builtAt: string
}

export const ADMIN_BUILD: AdminBuild =
  typeof __ADMIN_BUILD__ !== 'undefined'
    ? __ADMIN_BUILD__
    : { sha: 'dev', builtAt: '' }

export function formatBuildStamp(build: AdminBuild = ADMIN_BUILD): string {
  const sha = build.sha && build.sha !== 'dev' ? build.sha.slice(0, 7) : 'dev'
  return build.builtAt ? `${sha} · ${build.builtAt}` : sha
}

export function applyBuildStamp(doc: Document = document): string {
  const stamp = formatBuildStamp()
  doc.documentElement.dataset.build = stamp
  let meta = doc.querySelector<HTMLMetaElement>('meta[name="build"]')
  if (!meta) {
    meta = doc.createElement('meta')
    meta.name = 'build'
    doc.head.appendChild(meta)
  }
  meta.content = stamp
  ;(window as unknown as { __ECOMATE_ADMIN_BUILD__: AdminBuild }).__ECOMATE_ADMIN_BUILD__ =
    ADMIN_BUILD
  return stamp
}
