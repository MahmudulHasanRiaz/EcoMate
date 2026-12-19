import { NextResponse } from 'next/server'

export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string; platform: string }> },
) {
  const { token, platform } = await params
  const configured = (process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, '')
  if (!configured) {
    // Never redirect to a literal "undefined/..." URL.
    return NextResponse.json(
      { error: 'Catalog feed is not configured' },
      { status: 503 },
    )
  }
  // NEXT_PUBLIC_API_URL may already end in /api; the feed path adds it.
  const origin = configured.replace(/\/api$/, '')
  const backendUrl = `${origin}/api/v1/feeds/catalog/${encodeURIComponent(token)}/${encodeURIComponent(platform)}`
  return NextResponse.redirect(backendUrl, 302)
}
