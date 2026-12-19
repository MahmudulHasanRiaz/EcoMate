import { createFileRoute } from '@tanstack/react-router';
import { FeedsPage } from '@/features/feeds';
import { useEntitlementsStore } from '@/stores/entitlements-store';
import { requireFeature } from '@/lib/require-feature'

function ProductFeedsPage() {
  const loaded = useEntitlementsStore((s) => s.loaded);
  const hasFeature = useEntitlementsStore((s) => s.hasFeature);
  const featureAvailable = hasFeature('admin_product_feeds');

  if (!loaded) return null;
  if (!featureAvailable) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-muted-foreground">
        <p className="text-lg font-medium">Product Catalog Feeds</p>
        <p className="text-sm mt-2">This feature is not available in your current plan.</p>
      </div>
    );
  }
  return <FeedsPage />;
}

export const Route = createFileRoute('/_authenticated/mon/marketing/catalog/')({
  beforeLoad: () => requireFeature('admin_product_feeds'),
  component: ProductFeedsPage,
});
