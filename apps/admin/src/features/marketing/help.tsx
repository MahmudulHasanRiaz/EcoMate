import { useState } from 'react'
import { HelpCircle, Link2, Wallet, Target, BarChart3, Settings, AlertTriangle, CheckCircle2, ChevronRight, ExternalLink } from 'lucide-react'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Link } from '@tanstack/react-router'

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">{n}</div>
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">{title}</h3>
        <div className="text-sm text-muted-foreground leading-relaxed">{children}</div>
      </div>
    </div>
  )
}

function ConfigRow({ label, desc, example }: { label: string; desc: string; example?: string }) {
  return (
    <div className="rounded-[4px] border px-3 py-2">
      <div className="flex items-center gap-2">
        <code className="text-xs font-mono bg-muted px-1.5 py-0.5 rounded">{label}</code>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{desc}</p>
      {example && <p className="mt-1 text-xs text-muted-foreground">Example: <code className="font-mono">{example}</code></p>}
    </div>
  )
}

function TokenGuide({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <div className="rounded-[4px] border bg-muted/30">
      <button
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium text-primary hover:bg-muted/60 transition-colors"
      >
        <ChevronRight className={`h-4 w-4 shrink-0 transition-transform duration-200 ${open ? 'rotate-90' : ''}`} />
        <span>How to get an Access Token (Facebook for Developers)</span>
      </button>
      {open && (
        <div className="space-y-3 border-t px-4 py-3 text-sm text-muted-foreground">
          <Step n={1} title="Go to developers.facebook.com">
            <p>Open <code className="font-mono text-xs bg-muted px-1 rounded">https://developers.facebook.com</code> in your browser.</p>
            <p>Log in with your Facebook account.</p>
          </Step>
          <Step n={2} title="Create an app (skip if you already have one)">
            <p>"My Apps" → "Create App" → select the "Business" type.</p>
            <p>Enter an app name (for example "EcoMate Marketing") → "Create App".</p>
            <p className="text-xs">If you already have an app, skip this step.</p>
          </Step>
          <Step n={3} title="Open App Settings">
            <p>In the App Dashboard go to "Settings" → "Basic".</p>
            <p>Scroll down and copy the "App ID" and "App Secret".</p>
            <p className="text-xs">Enter these in EcoMate Settings as <code className="font-mono text-xs bg-muted px-1 rounded">marketing_app_id</code> and <code className="font-mono text-xs bg-muted px-1 rounded">marketing_app_secret</code>.</p>
          </Step>
          <Step n={4} title="Generate an Access Token">
            <p>Go to "Tools" → "Graph API Explorer".</p>
            <p>Select your app from the dropdown on the right.</p>
            <p>Click "Generate Access Token".</p>
          </Step>
          <Step n={5} title="Grant permissions">
            <p>In the popup, find and add the <code className="font-mono text-xs bg-muted px-1 rounded">ads_read</code> permission.</p>
            <p>Grant only <strong className="text-foreground">ads_read</strong> — no other permission is needed.</p>
            <p>Click "Generate Token".</p>
          </Step>
          <Step n={6} title="Copy the token into the Connections page">
            <p>Copy the generated token (a long string such as <code className="font-mono text-xs bg-muted px-1 rounded">EAAGm0P...</code>).</p>
            <p>Now open the <strong className="text-foreground">Connections</strong> page in EcoMate and paste this token into "Add connection".</p>
            <div className="flex items-start gap-2 rounded-[4px] border border-warning/30 bg-warning-soft p-2 text-xs text-warning">
              <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              <div>
                <p><strong>Important:</strong> The token expires by default in 1–2 days. To get a long-lived token:</p>
                <p className="mt-1">In Settings → "Token" click "Extend Access Token". That gives you a 60-day token.</p>
                <p className="mt-1">Then set <code className="font-mono">marketing_app_id</code> + <code className="font-mono">marketing_app_secret</code> in EcoMate Settings — the token will then auto-refresh.</p>
              </div>
            </div>
          </Step>
        </div>
      )}
    </div>
  )
}

export function MarketingHelp() {
  const [tokenOpen, setTokenOpen] = useState(false)
  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <HelpCircle className="h-5 w-5" />
          <h1 className="text-lg font-semibold">Marketing Attribution — Help</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Link to="/op/marketing">
            <Badge variant="outline" className="cursor-pointer hover:bg-muted">Back to dashboard</Badge>
          </Link>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <div className="mx-auto max-w-3xl space-y-6">

          {/* What it is */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">What is Marketing Attribution?</CardTitle>
            </CardHeader>
            <CardContent className="text-sm text-muted-foreground space-y-2">
              <p>When you run campaigns on Meta, TikTok or any other ad platform, EcoMate automatically tracks which order came from which campaign.</p>
              <p><strong className="text-foreground">Result:</strong> for each campaign you see how much was spent, how much revenue came in, and how much profit was made — all in one place.</p>
              <p className="text-xs">On the Dashboard you can see the <strong>verdict badge</strong> (Profitable / Near break-even / Loss-making) and the <strong>break-even CPA</strong> directly.</p>
            </CardContent>
          </Card>

          {/* Setup */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Settings className="h-4 w-4" /> Setup (first time)
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <Step n={1} title="Connect an Ad Platform (Meta / TikTok / Google)">
                <p>Go to <strong>Connections</strong> in the sidebar. Click "Add connection".</p>
                <p>Provide your ad platform&apos;s access token. EcoMate uses the token to read your ad data.</p>
                <TokenGuide open={tokenOpen} onToggle={() => setTokenOpen(!tokenOpen)} />
                <p className="text-xs"><strong>Important:</strong> the token only needs the <code>ads_read</code> permission. EcoMate never posts anything.</p>
              </Step>
              <Step n={2} title="Sync Ad Accounts">
                <p>Go to the <strong>Ad Accounts</strong> page. Click "Sync an account".</p>
                <p>Select your Facebook Ad Account. Once synced, all campaigns + daily insights arrive automatically.</p>
              </Step>
              <Step n={3} title="Add funding (optional)">
                <p>Go to the <strong>Funding</strong> page. Record how much money you put into each ad account.</p>
                <p>This is for bookkeeping — how much money actually moved from your bank/bKash into the ad account.</p>
              </Step>
              <Step n={4} title="Check attribution">
                <p>Go to the <strong>Attribution</strong> page. There you will see which order came from which campaign.</p>
                <p>When an order is confirmed, EcoMate automatically matches it to a campaign.</p>
              </Step>
            </CardContent>
          </Card>

          {/* How it works */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Target className="h-4 w-4" /> How it works
              </CardTitle>
            </CardHeader>
            <CardContent className="text-sm text-muted-foreground space-y-2">
              <div className="flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 mt-0.5 text-success shrink-0" />
                <p><strong className="text-foreground">Step 1:</strong> A customer sees your ad and comes to the website. The click ID (fbclid/ttclid) and UTM/tracking data are stored in EcoMate.</p>
              </div>
              <div className="flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 mt-0.5 text-success shrink-0" />
                <p><strong className="text-foreground">Step 2:</strong> The customer places an order. On confirmation the system automatically matches a campaign (session → click ID → UTM — the first match wins).</p>
              </div>
              <div className="flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 mt-0.5 text-success shrink-0" />
                <p><strong className="text-foreground">Step 3:</strong> Campaign spend + attributed revenue are combined to calculate profit, gross margin and break-even CPA.</p>
              </div>
              <div className="flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 mt-0.5 text-success shrink-0" />
                <p><strong className="text-foreground">Step 4:</strong> See all analytics on the Dashboard — verdict badge (Profitable / Near break-even / Loss-making), ROI, CAC and more.</p>
              </div>
            </CardContent>
          </Card>

          {/* Configuration */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Settings className="h-4 w-4" /> Configuration reference
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <ConfigRow
                label="Product cost allocation mode"
                desc="How campaign cost is split across each product."
                example="product_value | equal | quantity"
              />
              <ConfigRow
                label="Sync interval"
                desc="How often (in hours) data syncs from the ad platform."
                example="marketing_sync_interval_hours (default: 6)"
              />
              <ConfigRow
                label="Meta App credentials"
                desc="Used for token refresh. Works without them, but the token will not refresh itself once it expires."
                example="marketing_app_id + marketing_app_secret (from Settings)"
              />
              <ConfigRow
                label="FIFO consumption"
                desc="When prepaid credit is consumed — promotional credit is consumed first, then paid credit."
                example="Promotional credit consumed first (platform standard)"
              />
              <ConfigRow
                label="Prepaid account"
                desc="Auto-created asset account for the ad account — acts as the bridge between funding and consumption."
                example="Dr Marketing Prepaid / Cr Funding Account (when funding is confirmed)"
              />
              <ConfigRow
                label="Campaign deletion"
                desc="If a campaign is deleted on the provider, EcoMate keeps the local data and historical records."
                example="Soft delete only — local records preserved"
              />
            </CardContent>
          </Card>

          {/* Page guide */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <BarChart3 className="h-4 w-4" /> Page guide
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <div className="grid gap-2 sm:grid-cols-2">
                <Link to="/op/marketing" className="rounded-[4px] border px-3 py-2 hover:bg-muted transition-colors">
                  <p className="font-medium">Dashboard</p>
                  <p className="text-xs text-muted-foreground">Verdict, break-even CPA, gross margin, financial position — a summary of everything</p>
                </Link>
                <Link to="/op/marketing/connections" className="rounded-[4px] border px-3 py-2 hover:bg-muted transition-colors">
                  <p className="font-medium">Connections</p>
                  <p className="text-xs text-muted-foreground">Connect an ad platform (Meta token)</p>
                </Link>
                <Link to="/op/marketing/ad-accounts" className="rounded-[4px] border px-3 py-2 hover:bg-muted transition-colors">
                  <p className="font-medium">Ad Accounts</p>
                  <p className="text-xs text-muted-foreground">View synced ad accounts and add new ones</p>
                </Link>
                <Link to="/op/marketing/campaigns" className="rounded-[4px] border px-3 py-2 hover:bg-muted transition-colors">
                  <p className="font-medium">Campaigns</p>
                  <p className="text-xs text-muted-foreground">All campaigns — status, spend, attributed orders</p>
                </Link>
                <Link to="/op/marketing/funding" className="rounded-[4px] border px-3 py-2 hover:bg-muted transition-colors">
                  <p className="font-medium">Funding</p>
                  <p className="text-xs text-muted-foreground">Record how much money you put into each ad account</p>
                </Link>
                <Link to="/op/marketing/attribution" className="rounded-[4px] border px-3 py-2 hover:bg-muted transition-colors">
                  <p className="font-medium">Attribution</p>
                  <p className="text-xs text-muted-foreground">Which order came from which campaign</p>
                </Link>
                <Link to="/op/marketing/reports" className="rounded-[4px] border px-3 py-2 hover:bg-muted transition-colors">
                  <p className="font-medium">Reports</p>
                  <p className="text-xs text-muted-foreground">ROI, CAC, CPP — analytics and summaries</p>
                </Link>
                <Link to="/op/marketing/spend-snapshots" className="rounded-[4px] border px-3 py-2 hover:bg-muted transition-colors">
                  <p className="font-medium">Spend Snapshots</p>
                  <p className="text-xs text-muted-foreground">Daily product-level cost breakdown</p>
                </Link>
              </div>
            </CardContent>
          </Card>

          {/* Troubleshooting */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <AlertTriangle className="h-4 w-4" /> Common problems
              </CardTitle>
            </CardHeader>
            <CardContent className="text-sm text-muted-foreground space-y-3">
              <div>
                <p className="font-medium text-foreground">Campaigns not showing</p>
                <p>Check that a Meta token exists on the Connections page. If the token expired, add a new one. Check the sync status on the Ad Accounts page.</p>
              </div>
              <div>
                <p className="font-medium text-foreground">Funding not showing in the P&amp;L</p>
                <p>Confirm the funding — a journal entry is then auto-created (Dr Marketing Prepaid / Cr Funding Account). Promotional credit is tracked separately and is not counted as a P&amp;L expense.</p>
              </div>
              <div>
                <p className="font-medium text-foreground">Token expired</p>
                <p>A Meta token never lasts more than 60 days. Setting <code>marketing_app_id</code> + <code>marketing_app_secret</code> in Settings enables auto-refresh. Otherwise add a new token on the Connections page.</p>
              </div>
              <div>
                <p className="font-medium text-foreground">Attribution empty / incomplete</p>
                <p>Check whether the order was confirmed. Pending orders are never matched. Click ID / UTM / session — the first match wins and later ones do not overwrite it. Press "Recalculate".</p>
              </div>
            </CardContent>
          </Card>

        </div>
      </Main>
    </>
  )
}
