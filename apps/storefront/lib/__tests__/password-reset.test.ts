import { describe, it, expect, vi, beforeEach } from 'vitest';
import { authClient } from '../better-auth-client';
import { requestPasswordReset, resetPassword } from '../api/auth';

// Forgot password (login redesign Step 2): the new auth-api methods
// must call the BA emailOtp plugin exactly like the tenant admin's
// forgot flow does — requestPasswordReset({ email }) then
// resetPassword({ email, otp, password }) — and surface the server's
// message, falling back to a friendly one.
vi.mock('../better-auth-client', () => ({
  authClient: {
    emailOtp: {
      requestPasswordReset: vi.fn(),
      resetPassword: vi.fn(),
    },
  },
}));
vi.mock('../api-client', () => ({
  default: { get: vi.fn(), put: vi.fn() },
}));

const requestMock = vi.mocked(authClient.emailOtp.requestPasswordReset);
const resetMock = vi.mocked(authClient.emailOtp.resetPassword);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('requestPasswordReset', () => {
  it('calls emailOtp.requestPasswordReset with the email and resolves', async () => {
    requestMock.mockResolvedValue({ error: null } as never);
    await expect(requestPasswordReset('a@b.com')).resolves.toBeUndefined();
    expect(requestMock).toHaveBeenCalledWith({ email: 'a@b.com' });
  });

  it('throws the server message when the send fails', async () => {
    requestMock.mockResolvedValue({
      error: { body: { message: 'No account with this email.' } },
    } as never);
    await expect(requestPasswordReset('a@b.com')).rejects.toThrow(
      'No account with this email.',
    );
  });

  it('falls back to a friendly message when the server sent none', async () => {
    requestMock.mockResolvedValue({ error: {} } as never);
    await expect(requestPasswordReset('a@b.com')).rejects.toThrow(
      'Could not send the code',
    );
  });
});

describe('resetPassword', () => {
  it('calls emailOtp.resetPassword with email + otp + password and resolves', async () => {
    resetMock.mockResolvedValue({ error: null } as never);
    await expect(
      resetPassword('a@b.com', '123456', 'NewPass1!'),
    ).resolves.toBeUndefined();
    expect(resetMock).toHaveBeenCalledWith({
      email: 'a@b.com',
      otp: '123456',
      password: 'NewPass1!',
    });
  });

  it('throws the server message when the reset fails', async () => {
    resetMock.mockResolvedValue({
      error: { body: { message: 'Invalid code.' } },
    } as never);
    await expect(
      resetPassword('a@b.com', '000000', 'NewPass1!'),
    ).rejects.toThrow('Invalid code.');
  });

  it('falls back to a friendly message when the server sent none', async () => {
    resetMock.mockResolvedValue({ error: {} } as never);
    await expect(
      resetPassword('a@b.com', '123456', 'NewPass1!'),
    ).rejects.toThrow('Could not reset your password. Please try again.');
  });
});
