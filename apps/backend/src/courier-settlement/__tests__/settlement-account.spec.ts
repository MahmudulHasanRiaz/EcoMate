// Multiple Courier Accounts — invoice-level account derivation.
import { deriveInvoiceCredentialSetId } from '../reconciliation/matcher';

describe('deriveInvoiceCredentialSetId', () => {
  it('tags the invoice when every tagged row agrees on one account', () => {
    expect(
      deriveInvoiceCredentialSetId([
        { credentialSetId: 'set-1' },
        { credentialSetId: 'set-1' },
        { credentialSetId: null },
        {},
      ]),
    ).toBe('set-1');
  });

  it('mixed-account files stay null at invoice level (rows stay precise)', () => {
    expect(
      deriveInvoiceCredentialSetId([
        { credentialSetId: 'set-1' },
        { credentialSetId: 'set-2' },
      ]),
    ).toBeNull();
  });

  it('legacy-only / unmatched files stay null (legacy/default)', () => {
    expect(deriveInvoiceCredentialSetId([{ credentialSetId: null }, {}])).toBeNull();
    expect(deriveInvoiceCredentialSetId([])).toBeNull();
  });
});
