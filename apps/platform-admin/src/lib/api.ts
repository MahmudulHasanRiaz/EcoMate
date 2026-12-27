export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /**
     * Parsed error body, when the server sent JSON — e.g. a 409
     * optimistic-locking conflict carries `currentVersion` and
     * `changedKeys`, which the UI needs to offer a resolution.
     */
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function readJson<T>(response: Response): Promise<T> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const message =
      body && typeof body === 'object'
        ? (body as { message?: string | string[] }).message
        : undefined;
    const text = Array.isArray(message)
      ? message.join(' ')
      : typeof message === 'string' && message.trim()
        ? message
        : `Request failed (${response.status})`;
    throw new ApiError(text, response.status, body);
  }
  return body as T;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'Something went wrong. Please try again.';
}

/**
 * Plain operator-facing error (console P0, 2026-12-27): backend
 * internals must never reach a banner — the tenant Export failure
 * leaked "APP_ENCRYPTION_KEY AES-256-GCM leg not yet ported to
 * Rust" verbatim. A message naming an env var, a cipher, a porting
 * seam or a stack/SQL detail is replaced wholesale with `fallback`;
 * specific business messages (validation, SMTP auth, …) pass
 * through untouched.
 */
const INTERNAL_LEAK =
  /\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b|AES-\d|not yet ported|not_ported|\bseam\b|openssl|sqlx|panic|stack trace|\.rs:\d|INTERNAL_SERVICE/i;

export function plainActionError(
  error: unknown,
  fallback = 'Something went wrong. Please try again.',
): string {
  const raw = errorMessage(error);
  if (INTERNAL_LEAK.test(raw)) return fallback;
  if (/^internal server error$/i.test(raw.trim())) return fallback;
  if (/^request failed \(\d+\)$/i.test(raw.trim())) return fallback;
  return raw;
}

/**
 * Lane A: frame a load failure as a load failure. The raw backend text
 * "Internal server error" was rendered as page content (Inbox, Users,
 * Console inbox — 2026-12-26 audit); pages now show
 * "<What> could not be loaded. …" with a Retry, and the HTTP status is
 * preserved so the failing endpoint can be reported precisely.
 */
export function loadErrorMessage(error: unknown, what: string): string {
  const raw = errorMessage(error);
  const status = error instanceof ApiError ? error.status : undefined;
  const generic =
    /^internal server error$/i.test(raw.trim()) ||
    /^request failed \(\d+\)$/i.test(raw.trim());
  const detail = generic
    ? `The server returned an internal error${status ? ` (${status})` : ''}. Retry in a moment; if it persists, the backend endpoint needs attention.`
    : status && status >= 500
      ? `${raw} (server error ${status})`
      : raw;
  return `${what} could not be loaded. ${detail}`;
}
