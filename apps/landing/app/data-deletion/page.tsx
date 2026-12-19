import type { Metadata } from 'next';
import { SiteHeader } from '@/components/site-header';
import { fetchManagedLandingContent } from '@/lib/landing-content';

export const metadata: Metadata = {
  title: 'Data Deletion — EcoMate',
  description:
    'How to request deletion of your EcoMate account and the data connected through Facebook, Instagram and WhatsApp.',
  robots: { index: true, follow: false },
};

export default async function DataDeletionPage() {
  // Console contact email wins; the built-in address is EcoMate's own
  // published deletion contact when console contact is unset.
  const managed = await fetchManagedLandingContent();
  const contactEmail =
    (typeof managed?.en?.contact?.email === 'string' && managed.en.contact.email.trim()) ||
    'info@commercians.com';
  return (
    <>
      <SiteHeader />
      <main className="mk-legal">
        <p className="eyebrow">Data Deletion</p>
        <h1>Data Deletion Instructions</h1>
        <p className="legal-updated">Last updated: 19 December 2026.</p>
        <div className="mk-prose">
          <p>
            You can ask EcoMate to delete your account and the data
            associated with it — including data received through Facebook,
            Instagram and WhatsApp when you connected those channels to
            your EcoMate workspace.
          </p>
          <h2>How to request deletion</h2>
          <ol>
            <li>
              Email{' '}
              <a href={`mailto:${contactEmail}`}>{contactEmail}</a>{' '}
              from the email address registered to your EcoMate account,
              with the subject “Data deletion request”.
            </li>
            <li>
              Include your workspace/store name and store address
              (subdomain), and which connected channels (Facebook Page,
              Instagram, WhatsApp number) the request covers.
            </li>
            <li>
              We verify the request comes from the account owner, then
              delete the account data and confirm by email when deletion
              is complete.
            </li>
          </ol>
          <h2>What is deleted</h2>
          <ul>
            <li>
              Account and workspace data: store, products, orders,
              customers, media and settings.
            </li>
            <li>
              Connected-channel data: access tokens, channel connections
              and customer conversations received through Facebook,
              Instagram and WhatsApp.
            </li>
            <li>Staff/user accounts belonging to the workspace.</li>
          </ul>
          <h2>What may be kept</h2>
          <p>
            Billing and invoice records may be retained where required for
            accounting or legal obligations. Security and audit logs are
            kept for a limited period to protect the platform, then
            removed. Backups are rotated and deleted data leaves backups
            within the normal backup cycle.
          </p>
          <h2>Disconnecting a channel instead</h2>
          <p>
            If you only want to stop a channel, disconnect it inside your
            EcoMate workspace under Unified Inbox settings — access tokens
            for that channel are removed and no further messages are
            received or sent through it. Disconnecting does not delete
            your existing conversation history: it stays in your
            workspace, where you can keep reading it, until you request
            deletion above or close your account. Reconnecting the same
            Page or account resumes those same conversations. You can
            also remove EcoMate from your Facebook/Instagram account
            settings at any time.
          </p>
          <h2>Contact</h2>
          <p>
            Commercians, Mostul, 300 Feet, Purbachal Express Highway,
            Dhaka-1229, Bangladesh. Email:{' '}
            <a href={`mailto:${contactEmail}`}>{contactEmail}</a>.
          </p>
        </div>
      </main>
    </>
  );
}
