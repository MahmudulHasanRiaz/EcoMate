"use client";

// P5 (JS diet): tiny client island that preserves the Footer's historical
// behaviour of not rendering on /checkout, now that Footer itself is a
// Server Component and can no longer call usePathname().

import { usePathname } from "next/navigation";

/** Food pages render inside `.food-space`, whose universal
 *  `*{margin:0;padding:0}` reset out-specifies Tailwind utilities.
 *  The Classic checkout page (and thank-you) is Tailwind-styled, so
 *  inside that wrapper it rendered narrow and unstyled. Checkout
 *  routes render unwrapped; every other Food page keeps the wrap. */
export function FoodSpaceWrap({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  if (pathname && pathname.startsWith("/checkout")) return <>{children}</>;
  return (
    <div className="food-space">
      <div className="page">{children}</div>
    </div>
  );
}

export default function HideOnCheckout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  if (pathname && pathname.startsWith("/checkout")) return null;
  return <>{children}</>;
}
