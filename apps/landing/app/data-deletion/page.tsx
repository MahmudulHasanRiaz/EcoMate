import type { Metadata } from 'next';
import { SiteHeader } from '@/components/site-header';

export const metadata: Metadata = {
  title: 'Data Deletion Instructions — EcoMate',
  description:
    'How to request deletion of your EcoMate workspace data, including data received from Meta platforms.',
};

export default function DataDeletionPage() {
  return (
    <>
      <SiteHeader />
      <main className="mk-legal">
        <p className="eyebrow">Data Deletion</p>
        <h1>Data Deletion Instructions</h1>
        <p className="legal-updated">Last updated: 19 December 2026.</p>
        <div className="mk-prose">
          <p>
            You can request deletion of your EcoMate workspace and the data
            associated with it, including data received from Meta platforms
            (Facebook Pages, Instagram accounts, and WhatsApp Business
            accounts connected to EcoMate).
          </p>
          <h2>How to request deletion</h2>
          <ol>
            <li>
              Sign in to your EcoMate workspace admin and contact support
              from inside the workspace, or email the support address shown
              in your workspace.
            </li>
            <li>
              Use the subject line: <strong>Data deletion request</strong>.
            </li>
            <li>
              Include your workspace/store address (subdomain) and the
              email address of the workspace owner, so we can verify the
              request comes from the account owner.
            </li>
            <li>
              If you only want Meta platform data removed, say so in the
              request and name the connected Facebook Page, Instagram
              account, or WhatsApp Business account. You can also
              disconnect a channel at any time from your workspace
              Channels settings, which stops further data collection from
              that account.
            </li>
          </ol>
          <h2>What happens next</h2>
          <ul>
            <li>
              We verify the request with the workspace owner before deleting
              anything.
            </li>
            <li>
              When a workspace is deleted, its data is kept for 30 days
              (the restore window) and then permanently purged, including
              uploaded media and Meta platform data stored for that
              workspace.
            </li>
            <li>
              A full export taken before the purge is retained for 90 days
              and then deleted. Backups rotate on a
              daily/weekly/monthly/yearly schedule; deleted data
              disappears from backups as the rotation passes.
            </li>
            <li>
              We confirm by email when the deletion is complete. Data we
              must keep for legal, tax, or billing obligations is retained
              only for as long as those obligations require.
            </li>
          </ul>
          <h2>Shoppers</h2>
          <p>
            If you bought from a store powered by EcoMate and want your
            data deleted, contact that store directly — the store owner
            controls shopper data and can delete it using EcoMate tools.
          </p>
        </div>
      </main>
    </>
  );
}
