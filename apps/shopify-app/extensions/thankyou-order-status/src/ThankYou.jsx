// EcoMate thank-you block: COD amount to keep ready, delivery guidance,
// support, tracking link, upsell products — all config-driven (app server
// /api/thankyou-config, shop-metafield fallback). Absent config = hidden.
// Thank-you API limits: order may not exist yet; only confirmation number
// + total + selected payment option TYPE are exposed (no payment name).
import {
  reactExtension, BlockStack, InlineStack, Text, Heading, Link, Banner, Image,
  useSettings, useAppMetafields, useApi, useTotalAmount, useSelectedPaymentOptions,
} from '@shopify/ui-extensions-react/checkout';
import { useEffect, useState } from 'react';
import { buildModel, configFromMetafield } from './model.js';

export default reactExtension('purchase.thank-you.block.render', () => <Extension />);

function Extension() {
  const settings = useSettings();
  const appServerUrl = settings?.app_server_url;
  const shop = settings?.shop_domain;
  const { orderConfirmation } = useApi();
  const total = useTotalAmount();
  const paymentOptions = useSelectedPaymentOptions();
  const appMetafields = useAppMetafields();
  const [remote, setRemote] = useState(null);

  useEffect(() => {
    if (!appServerUrl || !shop) return;
    fetch(`${appServerUrl}/api/thankyou-config?shop=${encodeURIComponent(shop)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setRemote)
      .catch(() => {}); // metafield fallback below covers app-server outage
  }, [appServerUrl, shop]);

  const source = remote ?? configFromMetafield(appMetafields);
  if (!source?.thankYou) return null;
  const model = buildModel({
    config: source.thankYou,
    surface: 'thank-you',
    totalAmount: total?.amount,
    currency: total?.currencyCode || source.currency || 'BDT',
    paymentTypes: (paymentOptions || []).map((o) => o?.type).filter(Boolean),
    confirmationNumber: orderConfirmation?.current?.confirmationNumber
      ?? orderConfirmation?.current?.number ?? '',
    shop: shop || '',
  });
  if (!model.visible) return null;

  return (
    <BlockStack spacing="base">
      {model.heading ? <Heading level={2}>{model.heading}</Heading> : null}
      {model.cod ? <Banner status="info">{model.cod.message}</Banner> : null}
      {model.deliveryGuidance ? <Text>{model.deliveryGuidance}</Text> : null}
      {model.tracking ? (
        <Link to={model.tracking.url} external>{model.tracking.label}</Link>
      ) : null}
      {model.support ? (
        <BlockStack spacing="tight">
          <Text emphasis="bold">Need help with this order?</Text>
          <InlineStack spacing="base">
            {model.support.phone ? <Link to={model.support.phoneUrl}>{model.support.phone}</Link> : null}
            {model.support.whatsappUrl ? <Link to={model.support.whatsappUrl} external>WhatsApp</Link> : null}
            {model.support.email ? <Link to={`mailto:${model.support.email}`}>{model.support.email}</Link> : null}
          </InlineStack>
          {model.support.hours ? <Text appearance="subdued">{model.support.hours}</Text> : null}
        </BlockStack>
      ) : null}
      {model.upsells.length ? (
        <BlockStack spacing="tight">
          <Text emphasis="bold">{model.upsellHeading}</Text>
          {model.upsells.map((u) => (
            <InlineStack key={u.url} spacing="base" blockAlignment="center">
              {u.imageUrl ? <Image source={u.imageUrl} accessibilityDescription={u.title} /> : null}
              <Link to={u.url} external>{u.title}</Link>
              {u.formattedPrice ? <Text>{u.formattedPrice}</Text> : null}
            </InlineStack>
          ))}
        </BlockStack>
      ) : null}
    </BlockStack>
  );
}
