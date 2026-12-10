import { llmsTxt } from '@/lib/documentation';
import { fetchLandingSettings } from '@/lib/landing-settings';

export async function GET() {
  const { landingUrl } = await fetchLandingSettings();
  return new Response(llmsTxt(landingUrl.replace(/\/$/, '')), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
