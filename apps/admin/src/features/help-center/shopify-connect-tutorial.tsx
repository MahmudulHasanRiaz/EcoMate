/**
 * Shopify connect tutorial — static Help Center content (no CMS, no backend).
 *
 * Updated system (Boss D5/D18, 2026-12-01): one-click Connect + Authorize
 * via the standard Shopify OAuth authorization-code flow — the merchant
 * approves on Shopify, no Client ID / Client Secret / token copying.
 * WooCommerce one-click works the same way (approve on WooCommerce).
 * Manual credential connect stays in the dialog as a fallback only.
 *
 * Language: English throughout (one language per page — the tenant-admin
 * redesign spec). Shopify/EcoMate UI terms stay exactly as they appear on
 * screen, in the <Ui> chips.
 */

const WEBHOOK_TOPICS = [
  'orders/create',
  'orders/updated',
  'orders/delete',
  'products/update',
] as const

function Step({
  n,
  title,
  children,
}: {
  n: number
  title: string
  children: React.ReactNode
}) {
  return (
    <section aria-label={title} className="space-y-2">
      <h3 className="flex items-center gap-2 text-base font-semibold">
        <span
          aria-hidden="true"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground"
        >
          {n}
        </span>
        <span>{title}</span>
      </h3>
      <div className="space-y-2 pl-8 text-sm leading-relaxed">{children}</div>
    </section>
  )
}

function Ordered({ children }: { children: React.ReactNode }) {
  return <ol className="list-decimal space-y-1 pl-5">{children}</ol>
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-[4px] border bg-muted/50 p-3 text-sm leading-relaxed">
      {children}
    </p>
  )
}

function Ui({ children }: { children: React.ReactNode }) {
  return (
    <code className="rounded-[4px] bg-muted px-1 py-0.5 font-mono text-[13px]">
      {children}
    </code>
  )
}

export function ShopifyConnectTutorial() {
  return (
    <div className="space-y-6">
      <p className="text-sm leading-relaxed text-muted-foreground">
        Your Shopify store now connects in one click — you only approve on
        Shopify. No key, secret or token to copy.
      </p>

      <section aria-label="Before you start" className="space-y-2">
        <h3 className="text-base font-semibold">Before you start</h3>
        <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed">
          <li>Owner/admin access to the Shopify store — you can sign in to the Shopify admin</li>
          <li>EcoMate tenant admin login</li>
          <li>
            Shop domain — for example <Ui>your-shop.myshopify.com</Ui>
          </li>
        </ul>
      </section>

      <Step n={1} title="Start the connection from EcoMate">
        <Ordered>
          <li>
            In the EcoMate admin, go to <Ui>Sales Channels</Ui> → <Ui>Stores</Ui>
          </li>
          <li>
            Press the <Ui>Connect store</Ui> button
          </li>
          <li>
            Pick <Ui>Shopify</Ui> as the provider
          </li>
          <li>
            Fill in <Ui>Store name</Ui> and <Ui>Shop domain</Ui> (
            <Ui>your-shop.myshopify.com</Ui>)
          </li>
          <li>
            Press <Ui>Connect with Shopify</Ui>
          </li>
        </Ordered>
      </Step>

      <Step n={2} title="Approve on Shopify">
        <Ordered>
          <li>The browser takes you to Shopify — sign in if asked</li>
          <li>
            On the permissions page, press <Ui>Install app</Ui> / approve
          </li>
          <li>Once approved, the browser returns to EcoMate on its own</li>
        </Ordered>
        <Note>
          No custom app, scope setup or key copying is needed anymore — the
          EcoMate app is already listed on Shopify.
        </Note>
      </Step>

      <Step n={3} title="Run Test Connection">
        <Ordered>
          <li>
            On the store's page, press <Ui>Test connection</Ui>
          </li>
          <li>
            The connection is checked, and 4 webhooks are created for you:{' '}
            {WEBHOOK_TOPICS.map((t) => (
              <Ui key={t}>{t}</Ui>
            )).reduce<React.ReactNode[]>(
              (acc, el, i) => (i === 0 ? [el] : [...acc, ', ', el]),
              [],
            )}
          </li>
          <li>You do NOT create the webhooks manually in Shopify</li>
          <li>
            If everything checks out, press <Ui>Save &amp; Complete</Ui> in the
            sync configuration.
          </li>
        </Ordered>
      </Step>

      <section aria-label="WooCommerce store" className="space-y-2">
        <h3 className="text-base font-semibold">WooCommerce store</h3>
        <p className="text-sm leading-relaxed">
          WooCommerce is also one-click: <Ui>Connect store</Ui> →{' '}
          <Ui>WooCommerce</Ui> → fill in <Ui>Store name</Ui> and{' '}
          <Ui>Store URL</Ui> → press <Ui>Connect with WooCommerce</Ui> →
          approve on WooCommerce. No consumer key/secret to copy.
        </p>
      </section>

      <section aria-label="Manual connect (fallback)" className="space-y-2">
        <h3 className="text-base font-semibold">Manual connect (fallback)</h3>
        <p className="text-sm leading-relaxed">
          If one-click ever fails, manual connect is in the same dialog: for
          Shopify fill in <Ui>Shop domain</Ui>, <Ui>Client ID</Ui>,{' '}
          <Ui>Client Secret</Ui>; for WooCommerce fill in <Ui>Store URL</Ui>,{' '}
          <Ui>Consumer key</Ui>, <Ui>Consumer secret</Ui> and press{' '}
          <Ui>Create store</Ui>. In the normal case, use one-click.
        </p>
        <Note>
          In manual Shopify connect, do NOT paste the{' '}
          <Ui>Admin API access token</Ui> in place of the{' '}
          <Ui>Client Secret</Ui> — they are two different things; the connect
          will fail with a token.
        </Note>
      </section>

      <section aria-label="After connecting" className="space-y-2">
        <h3 className="text-base font-semibold">After connecting</h3>
        <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed">
          <li>
            You can push products from EcoMate to Shopify (<Ui>Push to store</Ui>)
          </li>
          <li>
            New Shopify orders arrive in EcoMate on their own and stay{' '}
            <Ui>Pending</Ui> — they are never auto-confirmed
          </li>
          <li>
            Cancelling an order in EcoMate also cancels it on Shopify
          </li>
          <li>
            Delivering an order in EcoMate marks it Fulfilled on Shopify
          </li>
        </ul>
      </section>

      <section aria-label="If something goes wrong" className="space-y-2">
        <h3 className="text-base font-semibold">If something goes wrong</h3>
        <ul className="space-y-2 text-sm leading-relaxed">
          <li>
            <span className="font-medium">
              The <Ui>Connect with Shopify</Ui> button does nothing:
            </span>{' '}
            check that both <Ui>Store name</Ui> and <Ui>Shop domain</Ui> are
            filled in — the domain must be in the{' '}
            <Ui>your-shop.myshopify.com</Ui> format.
          </li>
          <li>
            <span className="font-medium">The Shopify approval page never appears:</span>{' '}
            check that you are signed in to the Shopify admin as owner/admin,
            then try again.
          </li>
          <li>
            <span className="font-medium">Test connection fails:</span>{' '}
            check the shop domain, then reconnect with{' '}
            <Ui>Connect with Shopify</Ui>.
          </li>
          <li>
            <span className="font-medium">
              The order arrives as a guest, with no name/phone/address:
            </span>{' '}
            contact EcoMate support — customer data access needs checking.
          </li>
        </ul>
      </section>
    </div>
  )
}
