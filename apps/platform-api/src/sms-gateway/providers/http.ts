import { SmsFetch, SmsGatewayError } from '../sms-gateway.types';

/**
 * Shared provider HTTP helper: POST with a 10s timeout (mirrors the
 * platform-api `platformFetch` timeout). Transport failures become
 * SmsGatewayError; HTTP statuses are left to the adapter to map (each
 * provider has its own code table).
 */
export async function postWithTimeout(
  fetchFn: SmsFetch,
  url: string,
  init: { headers: Record<string, string>; body: string },
): Promise<{ ok: boolean; status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status, text: await res.text() };
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      throw new SmsGatewayError('timeout', 'SMS provider request timed out.');
    }
    throw new SmsGatewayError(
      'provider_error',
      `SMS provider request failed: ${(error as Error)?.message ?? 'unknown error'}`,
    );
  } finally {
    clearTimeout(timer);
  }
}
