import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as authApi from '@/lib/api/auth';
import { AuthProvider, useAuth } from '../AuthContext';
import {
  renderInto,
  flush,
} from '../../components/auth/__tests__/test-utils';

// The context must expose the forgot-password methods the redesigned
// /account page calls (login redesign Step 2) — a thin delegation to
// lib/api/auth, nothing more.
vi.mock('@/lib/api/auth', () => ({
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  getMe: vi.fn(),
  TwoFactorRequiredError: class TwoFactorRequiredError extends Error {},
}));
vi.mock('@/lib/better-auth-client', () => ({
  authClient: { useSession: () => ({ data: null, isPending: false }) },
}));

const requestMock = vi.mocked(authApi.requestPasswordReset);
const resetMock = vi.mocked(authApi.resetPassword);

let captured: ReturnType<typeof useAuth> | null = null;

function Probe() {
  captured = useAuth();
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  captured = null;
});

describe('AuthContext forgot-password wiring', () => {
  it('exposes requestPasswordReset delegating to authApi', async () => {
    requestMock.mockResolvedValue(undefined);
    const { unmount } = renderInto(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await flush();
    expect(captured).not.toBeNull();
    await captured!.requestPasswordReset('a@b.com');
    expect(requestMock).toHaveBeenCalledWith('a@b.com');
    unmount();
  });

  it('exposes resetPassword delegating to authApi with all three args', async () => {
    resetMock.mockResolvedValue(undefined);
    const { unmount } = renderInto(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await flush();
    expect(captured).not.toBeNull();
    await captured!.resetPassword('a@b.com', '123456', 'NewPass1!');
    expect(resetMock).toHaveBeenCalledWith('a@b.com', '123456', 'NewPass1!');
    unmount();
  });
});
