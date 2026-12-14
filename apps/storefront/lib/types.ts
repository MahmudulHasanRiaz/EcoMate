export interface MediaDerivatives {
  derivativeManifest: Record<string, string> | null;
  blurUrl: string | null;
}

export type MediaMeta = Record<string, MediaDerivatives>;

export interface VariantAttribute {
  id: string;
  value: string;
  image?: string;
  hexCode?: string;
  attribute: {
    id: string;
    name: string;
    swatchFit?: string | null;
  };
}

export interface Variant {
  id: string;
  sku: string;
  price: number;
  regularPrice: number;
  salePrice?: number;
  stock: number;
  image?: string;
  images?: string[];
  isActive: boolean;
  attributeValues: {
    attributeValue: VariantAttribute;
  }[];
}

export interface Product {
  id: string;
  mediaMeta?: MediaMeta;
  name: string;
  slug?: string;
  price: number;
  originalPrice?: number;
  priceRange?: { min: number; max: number };
  image: string;
  images?: string[];
  category: string;
  categoryId?: string;
  categorySlug?: string;
  brand?: { id: string; name: string; slug: string } | null;
  brandId?: string;
  badge?: string;
  saveAmount?: number;
  isFeatured?: boolean;
  description?: string;
  shortDesc?: string;
  stock?: number;
  rating?: number;
  sku?: string;
  basePrice?: number;
  salePrice?: number;
  type?: string;
  tags?: string[];
  isActive?: boolean;
  manageStock?: boolean;
  availabilityMode?: 'MANAGED_STOCK' | 'ALWAYS_IN_STOCK' | 'ALWAYS_OUT_OF_STOCK' | 'INVENTORY_CONTROLLED';
  variants?: Variant[];
  codAvailable?: boolean;
  descriptionSections?: ProductDescriptionSections;
  reviews?: Review[];
  reviewCount?: number;
  averageRating?: number;
  videoUrl?: string;
  videoPosition?: number;
  detailRows?: { label: string; value: string }[];
  showRelatedProducts?: boolean;
  /** Customization definition (public shape — no cost data). */
  customizations?: import('./customization').PublicCustomizationGroup[];
}

/**
 * P2 (speed plan §5): slim list-card projection of `Product`.
 *
 * List surfaces (homepage sections, PLP, related, search suggestions,
 * wishlist, cart upsells) render ONLY these fields. The full `Product`
 * carries description HTML, description sections, the sanitized
 * customization tree, every gallery image and the complete variant tree
 * for every row — on a 24-item list that was ~4.9 KB and 28 derivative
 * URLs per product (measured 2026-11-03) serialized into the RSC/HTML
 * payload, of which the card renders exactly one `small` derivative.
 *
 * Deliberately NOT here: description/shortDesc/descriptionSections,
 * customizations, detailRows, videoUrl, images[] (gallery), variants[]
 * (the variant picker lazy-fetches the full product on open — see
 * ProductCard), reviews. PDP paths keep using the full `Product`.
 *
 * `mediaMeta` is narrowed to the primary image only, with a
 * derivativeManifest carrying only the `small` entry the card renders.
 */
export interface ProductCardData {
  id: string;
  /** Narrowed media meta: primary image → { small } derivative only. */
  mediaMeta?: MediaMeta;
  name: string;
  slug?: string;
  price: number;
  originalPrice?: number;
  priceRange?: { min: number; max: number };
  /** Primary image URL (=== images[0] on the full product). */
  image: string;
  category: string;
  categoryId?: string;
  categorySlug?: string;
  brand?: { id: string; name: string; slug: string } | null;
  badge?: string;
  saveAmount?: number;
  isFeatured?: boolean;
  stock?: number;
  sku?: string;
  type?: string;
  tags?: string[];
  availabilityMode?: Product['availabilityMode'];
  /** Variant presence for the card UI (picker / "From" price / OOS). */
  hasVariants: boolean;
  variantCount: number;
  /** True when at least one active variant has stock > 0 (card OOS rule for variable products). */
  anyVariantInStock: boolean;
  rating?: number;
  reviewCount?: number;
  averageRating?: number;
}

export interface Category {
  id: string;
  mediaMeta?: MediaMeta;
  name: string;
  image: string;
  slug: string;
  parentId?: string | null;
  sortOrder?: number;
  isActive?: boolean;
  _count?: { products: number };
}

export interface ComboItemDetails {
  productId: string;
  productName: string;
  productImage?: string;
  productType?: string;
  /** Feed-consistent product identifier (product.sku) — for catalog matching. */
  sku?: string;
  variantId?: string;
  variantLabel?: string;
  /** Feed-consistent variant identifier (variant.sku) — for catalog matching. */
  variantSku?: string;
  quantity: number;
  price?: number;
  stock?: number;
  variants?: Variant[];
}

export interface User {
  id: string;
  firstName: string;
  lastName: string;
  username: string;
  email: string;
  phoneNumber: string;
  status: string;
  role: string;
  createdAt: string;
  updatedAt: string;
  /** True when an Employee record exists for this user (My HR access). */
  isEmployee?: boolean;
  /** Profile photo URL when the customer has one (OAuth/upload). */
  image?: string | null;
}

export interface Combo {
  id: string;
  name: string;
  slug: string;
  price: number;
  basePrice: number;
  originalPrice?: number;
  salePrice?: number;
  image?: string;
  images?: string[];
  discount?: string;
  description?: string;
  shortDesc?: string;
  items: ComboItemDetails[];
  categoryId?: string;
  category?: { id: string; name: string } | null;
  brandId?: string;
  brand?: { id: string; name: string } | null;
  isActive?: boolean;
  isFeatured?: boolean;
  tags?: string[];
  seoMeta?: any;
  startDate?: string | null;
  endDate?: string | null;
}

export interface OrderItem {
  id: string;
  productId?: string;
  variantId?: string;
  comboId?: string;
  product?: { id: string; name: string; image?: string; slug?: string };
  combo?: { id: string; name: string; image?: string };
  quantity: number;
  price: number;
}

export interface Order {
  id: string;
  displayId: string;
  customerId?: string;
  customer?: { id: string; firstName: string; lastName: string; phoneNumber?: string };
  statusId: string;
  status?: { id: string; name: string; color: string };
  items: OrderItem[];
  subtotal: number;
  shippingCharge: number;
  discount: number;
  total: number;
  shippingAddress?: any;
  createdAt: string;
  guestName?: string;
  guestPhone?: string;
}

export interface Review {
  id: string;
  productId: string;
  customerName: string;
  rating: number | null;
  text: string;
  createdAt: string;
}

export interface ProductDescriptionSections {
  tagline?: string;
  benefits?: string[];
  specifications?: string;
  stylingTip?: string;
  seoTags?: string[];
}

export interface CartItem {
  id: string;
  name: string;
  price: number;
  originalPrice?: number;
  image?: string;
  /** Parent product image — live onError fallback when the variant image 404s. */
  productImage?: string;
  quantity: number;
  category?: string;
  slug?: string;
  stock?: number;
  isCombo?: boolean;
  comboId?: string;
  comboItems?: ComboItemDetails[];
  comboSelections?: Record<string, string>;
  comboSelectionLabels?: Record<string, string>;
  comboSelectionAttributes?: Record<string, { name: string; value: string }[]>;
  variantId?: string;
  variantLabel?: string;
  variantAttributes?: { name: string; value: string }[];
  /** Chosen customization (selection + display lines + add-on split). */
  customization?: import('./customization').CartCustomization;
  /** Meta Catalog canonical id (sku || product.id, or variant sku) — resolved at add-to-cart time. */
  catalogId?: string;
  availabilityMode?: 'MANAGED_STOCK' | 'ALWAYS_IN_STOCK' | 'ALWAYS_OUT_OF_STOCK' | 'INVENTORY_CONTROLLED';
}
