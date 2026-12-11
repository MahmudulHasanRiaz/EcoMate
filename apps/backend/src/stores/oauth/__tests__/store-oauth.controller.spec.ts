import { StoreOAuthController } from '../store-oauth.controller';

/**
 * Regression (live 2026-12-03): WooCommerce wc-auth accepts ONLY 200
 * from the consumer-data callback. Nest's POST default 201 made Woo
 * show "unable to send the consumer data" and revoke the generated
 * key, so stored keys failed Test Connection (auth_error) and the
 * store stayed PENDING.
 */
describe('StoreOAuthController WooCommerce callback status', () => {
  it('answers 200, not Nest POST-default 201', () => {
    const code = Reflect.getMetadata(
      '__httpCode__',
      StoreOAuthController.prototype.wooCommerceCallback,
    );
    expect(code).toBe(200);
  });
});
