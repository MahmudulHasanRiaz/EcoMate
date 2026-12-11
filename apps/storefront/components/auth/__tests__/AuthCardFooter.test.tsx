import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { AuthCardFooter } from '../AuthCardFooter';

// renderToString escapes ' as &#x27; and inserts <!-- --> comments
// between static text and interpolated expressions ("Secured by <!-- -->
// Features Test Store"), so normalize before asserting on phrases.
function text(html: string): string {
  return html.replace(/<!-- -->/g, '').replace(/&#x27;/g, "'");
}

// The tenant admin login's AuthCardFooter pattern (round 2): a plain
// switch row + a distinct "Secured by …" muted strip. On the
// storefront the seal names the STORE, not EcoMate.
describe('AuthCardFooter', () => {
  it('sign-in mode: "Don\'t have an account? Sign up" + "Secured by {store}" strip', () => {
    const html = text(
      renderToString(
        <AuthCardFooter mode="sign-in" storeName="Features Test Store" onSwitchMode={() => {}} />,
      ),
    );
    expect(html).toContain("Don't have an account?");
    expect(html).toContain('Sign up');
    expect(html).toContain('Secured by Features Test Store');
    expect(html).not.toContain('Already have an account?');
  });

  it('sign-up mode: "Already have an account? Sign in" + same strip', () => {
    const html = text(
      renderToString(
        <AuthCardFooter mode="sign-up" storeName="Features Test Store" onSwitchMode={() => {}} />,
      ),
    );
    expect(html).toContain('Already have an account?');
    expect(html).toContain('Sign in');
    expect(html).toContain('Secured by Features Test Store');
    expect(html).not.toContain("Don't have an account?");
  });

  it('no store name → the seal falls back to "Secured by EcoMate"', () => {
    const html = text(renderToString(<AuthCardFooter mode="sign-in" onSwitchMode={() => {}} />));
    expect(html).toContain('Secured by EcoMate');
    const blank = text(
      renderToString(
        <AuthCardFooter mode="sign-in" storeName="   " onSwitchMode={() => {}} />,
      ),
    );
    expect(blank).toContain('Secured by EcoMate');
  });

  it('the strip is a distinct muted band (bg-gray-50) with a shield icon', () => {
    const html = renderToString(
      <AuthCardFooter mode="sign-in" storeName="Shop" onSwitchMode={() => {}} />,
    );
    expect(html).toContain('bg-gray-50');
    expect(html).toContain('<svg');
  });
});
