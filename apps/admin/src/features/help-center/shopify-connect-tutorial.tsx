/**
 * Shopify connect tutorial — static Help Center content (no CMS, no backend).
 *
 * Updated system (Boss D5/D18, 2026-12-01): one-click Connect + Authorize
 * via the standard Shopify OAuth authorization-code flow — the merchant
 * approves on Shopify, no Client ID / Client Secret / token copying.
 * WooCommerce one-click works the same way (approve on WooCommerce).
 * Manual credential connect stays in the dialog as a fallback only.
 *
 * Language: simple Bangla, Smart Mix — Shopify/EcoMate UI terms stay in
 * ENGLISH exactly as they appear on screen.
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
        Shopify store ekhon one-click-e connect hoy — Shopify-te approve
        korlei hobe. Kono key, secret ba token copy korte hobe na.
      </p>

      <section aria-label="Age ja lagbe" className="space-y-2">
        <h3 className="text-base font-semibold">Age ja lagbe</h3>
        <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed">
          <li>Shopify store-er owner/admin access — Shopify admin-e dhukte parben</li>
          <li>EcoMate tenant admin login</li>
          <li>
            Shop domain — jemon <Ui>apnar-dokan.myshopify.com</Ui>
          </li>
        </ul>
      </section>

      <Step n={1} title="EcoMate theke connect shuru koren">
        <Ordered>
          <li>
            EcoMate admin-e jan: <Ui>Sales Channels</Ui> → <Ui>Stores</Ui>
          </li>
          <li>
            <Ui>Connect store</Ui> button chapen
          </li>
          <li>
            Provider theke <Ui>Shopify</Ui> select koren
          </li>
          <li>
            <Ui>Store name</Ui> ar <Ui>Shop domain</Ui> boshan (
            <Ui>apnar-dokan.myshopify.com</Ui>)
          </li>
          <li>
            <Ui>Connect with Shopify</Ui> chapen
          </li>
        </Ordered>
      </Step>

      <Step n={2} title="Shopify-te approve koren">
        <Ordered>
          <li>Browser nije theke Shopify-te niye jabe — login chaile login koren</li>
          <li>
            Permission-er page ashle <Ui>Install app</Ui> / approve chapen
          </li>
          <li>Approve hole browser nije theke EcoMate-te fire asbe</li>
        </Ordered>
        <Note>
          Custom app banano, scope set kora, key copy kora — egula ar lagbe
          na. EcoMate app-ta Shopify-te already ready ache.
        </Note>
      </Step>

      <Step n={3} title="Test Connection chapen">
        <Ordered>
          <li>
            Store-er page-e <Ui>Test connection</Ui> chapen
          </li>
          <li>
            Connection check hobe, ar 4-ta webhook nije theke banabe:{' '}
            {WEBHOOK_TOPICS.map((t) => (
              <Ui key={t}>{t}</Ui>
            )).reduce<React.ReactNode[]>(
              (acc, el, i) => (i === 0 ? [el] : [...acc, ', ', el]),
              [],
            )}
          </li>
          <li>Shopify-te giye nije theke webhook banate hobe NA</li>
          <li>
            Sob thik thakle Sync configuration theke <Ui>Save &amp; Complete</Ui>{' '}
            chapen.
          </li>
        </Ordered>
      </Step>

      <section aria-label="WooCommerce store" className="space-y-2">
        <h3 className="text-base font-semibold">WooCommerce store</h3>
        <p className="text-sm leading-relaxed">
          WooCommerce-o one-click: <Ui>Connect store</Ui> → <Ui>WooCommerce</Ui>{' '}
          → <Ui>Store name</Ui> ar <Ui>Store URL</Ui> boshan →{' '}
          <Ui>Connect with WooCommerce</Ui> chapen → WooCommerce-e approve
          koren. Consumer key/secret copy korte hobe na.
        </p>
      </section>

      <section aria-label="Manual connect (fallback)" className="space-y-2">
        <h3 className="text-base font-semibold">Manual connect (fallback)</h3>
        <p className="text-sm leading-relaxed">
          One-click-e somossha hole manual connect-o ache, eki dialog-e:
          Shopify-r jonno <Ui>Shop domain</Ui>, <Ui>Client ID</Ui>,{' '}
          <Ui>Client Secret</Ui>; WooCommerce-er jonno <Ui>Store URL</Ui>,{' '}
          <Ui>Consumer key</Ui>, <Ui>Consumer secret</Ui> bosiye{' '}
          <Ui>Create store</Ui> chapen. Normal khetre one-click-ei use koren.
        </p>
        <Note>
          Manual Shopify connect-e <Ui>Client Secret</Ui>-er jaygay{' '}
          <Ui>Admin API access token</Ui> bosaben NA — duita alada jinis,
          token bosale connect hobe na.
        </Note>
      </section>

      <section aria-label="Connect korar por ki hobe" className="space-y-2">
        <h3 className="text-base font-semibold">Connect korar por ki hobe</h3>
        <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed">
          <li>
            EcoMate theke product Shopify-te push kora jay (<Ui>Push to store</Ui>)
          </li>
          <li>
            Shopify-te notun order hole EcoMate-te nije theke chole ashe,{' '}
            <Ui>Pending</Ui> hoye thake — nije theke Confirmed hoy na
          </li>
          <li>
            EcoMate-te order Cancel korle Shopify-teo Cancelled hoy
          </li>
          <li>
            EcoMate-te order Delivered korle Shopify-te Fulfilled hoy
          </li>
        </ul>
      </section>

      <section aria-label="Somossha hole" className="space-y-2">
        <h3 className="text-base font-semibold">Somossha hole</h3>
        <ul className="space-y-2 text-sm leading-relaxed">
          <li>
            <span className="font-medium">
              <Ui>Connect with Shopify</Ui> button kaj kore na:
            </span>{' '}
            <Ui>Store name</Ui> ar <Ui>Shop domain</Ui> duitai bosano ache kina
            dekhen — domain hobe <Ui>apnar-dokan.myshopify.com</Ui> format-e.
          </li>
          <li>
            <span className="font-medium">Shopify approve page ashe na:</span>{' '}
            Shopify admin-e owner/admin hishebe login ache kina dekhen, tarpor
            abar try koren.
          </li>
          <li>
            <span className="font-medium">Test connection fail kore:</span>{' '}
            Shop domain thik ache kina dekhen, tarpor abar{' '}
            <Ui>Connect with Shopify</Ui> diye reconnect koren.
          </li>
          <li>
            <span className="font-medium">
              Order Guest hoye ashe, naam/phone/thikana nai:
            </span>{' '}
            EcoMate support-ke janan — customer data access check korte hobe.
          </li>
        </ul>
      </section>
    </div>
  )
}
