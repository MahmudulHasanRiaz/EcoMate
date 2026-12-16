import type { Metadata } from 'next';
import { SiteHeader } from '@/components/site-header';
import { fetchBranding } from '@/lib/branding';

export const metadata: Metadata = {
  title: 'Data Deletion — EcoMate',
  description:
    'How to request deletion of your EcoMate account and the data connected through Facebook, Instagram, WhatsApp and Threads.',
  // Meta validates this URL from App Settings and rejects pages that
  // tell its crawler not to index them, so this legal page opts out of
  // the site-wide indexing kill-switch (see app/robots.ts). Only this
  // page is indexable; the rest of the site stays noindex while the
  // console indexing toggle is off.
  robots: { index: true, follow: false },
};

export default async function DataDeletionPage() {
  const { platformName } = await fetchBranding();
  return (
    <>
      <SiteHeader />
      <main className="mk-legal">
        <p className="eyebrow">Data Deletion</p>
        <h1>Data Deletion Instructions</h1>
        <p className="legal-updated">Last updated: 16 December 2026.</p>
        <div className="mk-prose">
          <p>
            You can ask {platformName} to delete your account and the data
            associated with it — including data received through Facebook,
            Instagram, WhatsApp and Threads when you connected those channels
            to your {platformName} workspace.
          </p>
          <h2>How to request deletion</h2>
          <ol>
            <li>
              Email{' '}
              <a href="mailto:info@commercians.com">info@commercians.com</a>{' '}
              from the email address registered to your {platformName}{' '}
              account, with the subject “Data deletion request”.
            </li>
            <li>
              Include your workspace/store name and store address (subdomain),
              and which connected channels (Facebook Page, Instagram,
              WhatsApp number, Threads) the request covers.
            </li>
            <li>
              We verify the request comes from the account owner, then delete
              the account data and confirm by email when deletion is complete.
            </li>
          </ol>
          <h2>What is deleted</h2>
          <ul>
            <li>Account and workspace data: store, products, orders, customers, media and settings.</li>
            <li>
              Connected-channel data: access tokens, channel connections and
              customer conversations received through Facebook, Instagram,
              WhatsApp and Threads.
            </li>
            <li>Staff/user accounts belonging to the workspace.</li>
          </ul>
          <h2>What may be kept</h2>
          <p>
            Billing and invoice records may be retained where required for
            accounting or legal obligations. Security and audit logs are kept
            for a limited period to protect the platform, then removed.
            Backups are rotated and deleted data leaves backups within the
            normal backup cycle.
          </p>
          <h2>Disconnecting a channel instead</h2>
          <p>
            If you only want to stop a channel, disconnect it inside your{' '}
            {platformName} workspace under Unified Inbox settings — access
            tokens for that channel are removed and no further messages are
            received or sent through it. Disconnecting does not delete your
            existing conversation history: it stays in your workspace, where
            you can keep reading it, until you request deletion above or
            close your account. Reconnecting the same Page or account
            resumes those same conversations. You can also remove{' '}
            {platformName} from your
            Facebook/Instagram account settings at any time.
          </p>
          <h2>Contact</h2>
          <p>
            Commercians, Mostul, 300 Feet, Purbachal Express Highway,
            Dhaka-1229, Bangladesh. Email:{' '}
            <a href="mailto:info@commercians.com">info@commercians.com</a>.
          </p>
        </div>
      </main>
    </>
  );
}
