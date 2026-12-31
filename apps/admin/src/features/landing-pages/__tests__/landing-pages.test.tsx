import { describe, it, expect } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { CustomPreviewFrame, PromptReferenceModal } from '../index'
import {
  AI_INSTRUCTION_SECTIONS,
  CHECKOUT_MOUNT_HTML,
  buildAiInstructions,
} from '../ai-instructions'
import {
  buildClonePayload,
  buildCustomPreviewDocument,
  buildPreviewUrl,
  buildSavePayload,
  buildStorefrontPageUrl,
  CUSTOM_PREVIEW_CSP,
  computeCustomPreviewScale,
  CUSTOM_PREVIEW_SANDBOX,
  CUSTOM_PREVIEW_VIEWPORTS,
  extractApiErrorMessage,
  getLandingPageStatus,
  isCustomCodeEmpty,
  mergeTrackingJson,
  openPreviewWindow,
} from '../helpers'

describe('getLandingPageStatus', () => {
  it('is Draft when never published', () => {
    expect(
      getLandingPageStatus({ isActive: false, isDraft: true, publishedAt: null }),
    ).toBe('Draft')
  })

  it('is Published when active and not a draft', () => {
    expect(
      getLandingPageStatus({ isActive: true, isDraft: false, publishedAt: '2026-11-14T00:00:00Z' }),
    ).toBe('Published')
  })

  it('is Unpublished when published once and now inactive (backend unpublish leaves isDraft false)', () => {
    expect(
      getLandingPageStatus({ isActive: false, isDraft: false, publishedAt: '2026-11-14T00:00:00Z' }),
    ).toBe('Unpublished')
  })

  it('is Unpublished when publishedAt is set even if isDraft is true', () => {
    expect(
      getLandingPageStatus({ isActive: false, isDraft: true, publishedAt: '2026-11-14T00:00:00Z' }),
    ).toBe('Unpublished')
  })
})

describe('mergeTrackingJson', () => {
  it('preserves ogImage and other keys, only setting primaryColor', () => {
    expect(
      mergeTrackingJson({ ogImage: 'https://cdn.example.com/og.jpg', foo: 'bar' }, '#123456'),
    ).toEqual({ ogImage: 'https://cdn.example.com/og.jpg', foo: 'bar', primaryColor: '#123456', contactWidgetEnabled: true })
  })

  it('starts from an empty object when nothing was stored', () => {
    expect(mergeTrackingJson(null, '#123456')).toEqual({ primaryColor: '#123456', contactWidgetEnabled: true })
    expect(mergeTrackingJson(undefined, '#123456')).toEqual({ primaryColor: '#123456', contactWidgetEnabled: true })
  })
})

describe('buildSavePayload (handleSave)', () => {
  const base = {
    title: 'Summer Sale',
    slug: 'summer-sale',
    templateId: 'clothing',
    sections: [{ type: 'hero', title: 'Hi' }],
    customHtml: '<div>hi</div>',
    customCss: '.hero { color: red; }',
    customJs: 'console.log(1)',
    productIds: ['p1'],
    primaryColor: '#3730a3',
    existingTrackingJson: { ogImage: 'https://cdn.example.com/og.jpg' },
  }

  it('includes customCss + customJs and merges trackingJson for a custom page', () => {
    const payload = buildSavePayload({ ...base, pageType: 'custom' })
    expect(payload.customCss).toBe('.hero { color: red; }')
    expect(payload.customJs).toBe('console.log(1)')
    expect(payload.customHtml).toBe('<div>hi</div>')
    // Sections/templateId survive a custom-mode save too — switching
    // mode and saving must never wipe the other mode's work.
    expect(payload.sections).toEqual([{ type: 'hero', title: 'Hi' }])
    expect(payload.templateId).toBe('clothing')
    expect(payload.trackingJson).toEqual({
      ogImage: 'https://cdn.example.com/og.jpg',
      primaryColor: '#3730a3',
      contactWidgetEnabled: true,
    })
  })

  it('preserves all custom code on a template page (switching mode never wipes code)', () => {
    const payload = buildSavePayload({ ...base, pageType: 'template' })
    expect(payload.customHtml).toBe('<div>hi</div>')
    expect(payload.customCss).toBe('.hero { color: red; }')
    expect(payload.customJs).toBe('console.log(1)')
    expect(payload.sections).toEqual([{ type: 'hero', title: 'Hi' }])
    expect(payload.trackingJson.ogImage).toBe('https://cdn.example.com/og.jpg')
  })

  it('saves contact widget off for both template and custom pages', () => {
    for (const pageType of ['template', 'custom']) {
      const payload = buildSavePayload({ ...base, pageType, contactWidgetEnabled: false })
      expect(payload.trackingJson.contactWidgetEnabled).toBe(false)
    }
  })

  it('never sends comboIds', () => {
    const payload = buildSavePayload({ ...base, pageType: 'custom' })
    expect('comboIds' in payload).toBe(false)
  })
})

describe('preview / view URLs', () => {
  it('preview URL is absolute with the storefront origin', () => {
    const url = buildPreviewUrl('summer-sale', 'https://demo.ecomate.bd')
    expect(url).toBe('https://demo.ecomate.bd/landing/summer-sale?preview=true')
    expect(url.startsWith('http')).toBe(true)
  })

  it('preview URL defaults to the configured storefront origin (absolute, never relative)', () => {
    const url = buildPreviewUrl('summer-sale')
    expect(url.startsWith('http')).toBe(true)
    expect(url.endsWith('/landing/summer-sale?preview=true')).toBe(true)
  })

  it('preview window keeps a navigable handle (noopener would return null and strand about:blank)', () => {
    const fake = { opener: {} as unknown, location: { href: '' }, close: () => {} }
    const calls: unknown[][] = []
    const win = openPreviewWindow((...args: unknown[]) => { calls.push(args); return fake })
    expect(calls).toEqual([['', '_blank']])
    expect(win).toBe(fake)
    expect(fake.opener).toBeNull()
    win!.location.href = buildPreviewUrl('summer-sale', 'https://demo.ecomate.bd')
    expect(fake.location.href).toBe('https://demo.ecomate.bd/landing/summer-sale?preview=true')
  })

  it('published page URL is absolute with the storefront origin', () => {
    expect(buildStorefrontPageUrl('summer-sale', 'https://demo.ecomate.bd')).toBe(
      'https://demo.ecomate.bd/landing/summer-sale',
    )
  })
})

describe('AI instructions (single shared source)', () => {
  it('copied text grants full HTML/CSS/JS freedom with the sandbox contract', () => {
    const text = buildAiInstructions()
    // Full freedom — no allowlist, no no-JS rule
    expect(text).toContain('full HTML, CSS and JavaScript freedom')
    expect(text).toContain('NO allowlist')
    expect(text).not.toContain('NO JavaScript')
    expect(text).not.toContain('never Tailwind classes')
    expect(text).toContain('@font-face')
    // Sandbox hard edges stated honestly (live CSP blocks these):
    expect(text).toContain('Network egress is blocked')
    expect(text).toContain('external')
    expect(text).toContain('384 KB')
    // EcoMate bridge documented, not denied:
    expect(text).toContain('EcoMate.products')
    expect(text).toContain('EcoMate.checkout.submit')
    expect(text).not.toContain('not assume any EcoMate global')
    // Fragment or full document; CSS unscoped
    expect(text).toContain('complete document')
    expect(text).toContain('NOT scoped')
    // Sandboxed iframe limits are stated honestly
    expect(text).toContain('sandboxed iframe with an opaque origin')
    expect(text).toContain('localStorage/sessionStorage')
    // Checkout mount point + products/tracking platform pieces
    expect(text).toContain(CHECKOUT_MOUNT_HTML)
    expect(text).toContain('Products tab')
    expect(text).toContain('fires automatically')
    // Three return blocks + requirements slot
    expect(text).toContain('Return THREE blocks')
    expect(text).toContain('[Describe your page here')
  })

  it('includes the caller requirements in the requirements slot', () => {
    const text = buildAiInstructions('Bengali hero for a winter jacket sale.')
    expect(text).toContain('Bengali hero for a winter jacket sale.')
  })

  it('modal content matches the copied text (single source — every section is in the copy)', () => {
    const text = buildAiInstructions()
    expect(AI_INSTRUCTION_SECTIONS.length).toBeGreaterThan(0)
    for (const section of AI_INSTRUCTION_SECTIONS) {
      expect(text).toContain(section.title)
      expect(text).toContain(section.content)
    }
  })
})

describe('buildCustomPreviewDocument (sandboxed preview)', () => {
  it('wraps a fragment with CSS in head and JS last in body, unscoped', () => {
    const doc = buildCustomPreviewDocument({
      customHtml: '<section class="hero">Hi</section><div id="ecomate-checkout-mount"></div>',
      customCss: 'body { margin: 0 } .hero { color: red }',
      customJs: 'document.querySelector(".hero").textContent = "Yo"',
      title: 'Sale <b>now</b>',
    })
    expect(doc).toContain('<!DOCTYPE html>')
    expect(doc).toContain('<title>Sale &lt;b&gt;now&lt;/b&gt;</title>')
    expect(doc.indexOf('body { margin: 0 }')).toBeLessThan(doc.indexOf('</head>'))
    expect(doc.indexOf('textContent = "Yo"')).toBeGreaterThan(doc.indexOf('class="hero"'))
    // Preview carries the live sandbox CSP + inert EcoMate stub, so
    // preview fails exactly where the published page fails.
    expect(doc).toContain(CUSTOM_PREVIEW_CSP)
    expect(CUSTOM_PREVIEW_CSP).toContain("connect-src 'none'")
    expect(doc).toContain('window.EcoMate=')
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('class="hero"'))
    // Checkout mount placeholder styling is preview-only sugar
    expect(doc).toContain('#ecomate-checkout-mount:empty')
  })

  it('uses a full document as-is and injects CSS/JS fields into it', () => {
    const doc = buildCustomPreviewDocument({
      customHtml: '<!DOCTYPE html><html><head><title>X</title></head><body><h1>Hi</h1><script>inline()</script></body></html>',
      customCss: 'h1 { color: blue }',
      customJs: 'fieldJs()',
    })
    expect(doc.match(/<!DOCTYPE html>/gi)).toHaveLength(1)
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<title>X</title>'))
    expect(doc.indexOf('h1 { color: blue }')).toBeLessThan(doc.indexOf('</head>'))
    expect(doc.indexOf('fieldJs()')).toBeGreaterThan(doc.indexOf('inline()'))
    expect(doc.indexOf('fieldJs()')).toBeLessThan(doc.indexOf('</body>'))
  })

  it('a literal closing tag inside JS/CSS strings cannot break out of its element', () => {
    const doc = buildCustomPreviewDocument({
      customHtml: '<p>x</p>',
      customCss: '.a::after { content: "</style>" }',
      customJs: 'const s = "</script><script>alert(1)"',
    })
    expect(doc).toContain('<\\/style>')
    expect(doc).toContain('<\\/script>')
    // Only the real injected elements close: the EcoMate stub script
    // plus the user JS script — the escaped string adds none.
    expect(doc.match(/<\/script>/g)).toHaveLength(2)
  })

  it('empty CSS/JS fields inject no empty elements (stub script only)', () => {
    const doc = buildCustomPreviewDocument({ customHtml: '<p>x</p>', customCss: '  ', customJs: '' })
    expect(doc.match(/<script>/g)).toHaveLength(1)
    expect(doc).toContain('window.EcoMate=')
    expect(doc).toContain('<p>x</p>')
  })

  it('sandbox is allow-scripts ONLY (never allow-same-origin)', () => {
    expect(CUSTOM_PREVIEW_SANDBOX).toBe('allow-scripts')
    expect(CUSTOM_PREVIEW_SANDBOX).not.toContain('allow-same-origin')
    expect(CUSTOM_PREVIEW_SANDBOX).not.toContain('allow-top-navigation')
    expect(CUSTOM_PREVIEW_SANDBOX).not.toContain('allow-popups')
    expect(CUSTOM_PREVIEW_SANDBOX).not.toContain('allow-forms')
  })
})

describe('CustomPreviewFrame', () => {
  it('renders an iframe with the exact sandbox and srcDoc', async () => {
    const doc = buildCustomPreviewDocument({ customHtml: '<h1>Hi</h1>', customCss: '', customJs: 'x()' })
    const { container } = await render(<CustomPreviewFrame doc={doc} device='mobile' nonce={0} />)
    const iframe = container.querySelector('iframe')
    expect(iframe).not.toBeNull()
    expect(iframe!.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe!.getAttribute('srcdoc')).toContain('<h1>Hi</h1>')
    expect(iframe!.style.width).toBe('390px')
  })

  it('desktop renders at a true 1280px layout width, scaled to fit', async () => {
    const doc = buildCustomPreviewDocument({ customHtml: '<h1>Hi</h1>', customCss: '', customJs: '' })
    const { container } = await render(<CustomPreviewFrame doc={doc} device='desktop' nonce={0} />)
    const iframe = container.querySelector('iframe')
    expect(iframe!.style.width).toBe('1280px')
    expect(iframe!.style.height).toBe('800px')
    expect(container.textContent).toContain('Desktop · 1280px')
  })

  it('scale fits the section and never upscales', () => {
    expect(CUSTOM_PREVIEW_VIEWPORTS.desktop.width).toBe(1280)
    expect(CUSTOM_PREVIEW_VIEWPORTS.mobile.width).toBe(390)
    expect(computeCustomPreviewScale(640, 'desktop')).toBe(0.5)
    expect(computeCustomPreviewScale(2000, 'desktop')).toBe(1)
    expect(computeCustomPreviewScale(195, 'mobile')).toBe(0.5)
    expect(computeCustomPreviewScale(0, 'mobile')).toBe(1)
  })
})

describe('clone / empty / error helpers', () => {
  it('clone copies HTML+CSS+JS and trackingJson, never comboIds', () => {
    const payload = buildClonePayload({
      id: '1', title: 'Sale', slug: 'sale', pageType: 'custom', templateId: null,
      sections: [], customHtml: '<p>a</p>', customCss: '.a{}', customJs: 'go()',
      productIds: ['p1'], comboIds: ['c1'], trackingJson: { primaryColor: '#111111' },
      isActive: true, isDraft: false, publishedAt: null, createdAt: '', updatedAt: '',
    } as any, 123)
    expect(payload.slug).toBe('sale-copy-123')
    expect(payload.customJs).toBe('go()')
    expect(payload.customHtml).toBe('<p>a</p>')
    expect(payload.trackingJson).toEqual({ primaryColor: '#111111' })
    expect('comboIds' in payload).toBe(false)
  })

  it('clone of a max-length title still fits the 200-char backend cap', () => {
    const payload = buildClonePayload({
      title: 't'.repeat(200), slug: 'sale', pageType: 'custom', templateId: null,
      sections: [], customHtml: '', customCss: '', customJs: '',
      productIds: [], comboIds: [], trackingJson: {},
    } as any, 123)
    expect(payload.title.length).toBeLessThanOrEqual(200)
  })

  it('custom code is empty only when all three fields are blank', () => {
    expect(isCustomCodeEmpty('', ' ', '\n')).toBe(true)
    expect(isCustomCodeEmpty('', '', 'go()')).toBe(false)
    expect(isCustomCodeEmpty('<p>x</p>', '', '')).toBe(false)
  })

  it('array validation messages are joined, strings pass through, fallback applies', () => {
    expect(extractApiErrorMessage({ response: { data: { message: ['a', 'b'] } } })).toBe('a\nb')
    expect(extractApiErrorMessage({ response: { data: { message: 'Nope' } } })).toBe('Nope')
    expect(extractApiErrorMessage({}, 'Publish failed')).toBe('Publish failed')
  })
})

describe('PromptReferenceModal', () => {
  it('renders the full-freedom contract', async () => {
    const { getByText, getByRole } = await render(<PromptReferenceModal />)
    await userEvent.click(getByRole('button', { name: 'Prompt Reference' }))
    await expect.element(getByText('Three fields — HTML, CSS, JavaScript, full freedom')).toBeInTheDocument()
    await expect.element(getByText('JavaScript — runs in a sandboxed iframe')).toBeInTheDocument()
    await expect.element(getByText('Checkout — ONE engine everywhere (mount recommended)')).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Copy AI instructions' })).toBeInTheDocument()
  })
})
