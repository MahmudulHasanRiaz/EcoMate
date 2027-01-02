/** Food listing — exact Space listingHTML (wrap listing /
 * page-head kicker+title / grid / empty-box), product data
 * from the engine. Recently viewed only on All Products,
 * exactly like Space (collections don't show it). */
import ProductCard from "@/components/ProductCard";
import FoodRecent from "../builder/FoodRecent";
import "../builder/food-space.css";

export default function FoodListing({
  kicker, titleEn, titleBn, products, emptyText, showRecent,
}: {
  kicker: string;
  titleEn: string;
  titleBn?: string;
  products: any[];
  emptyText: string;
  showRecent?: boolean;
}) {
  return (
    <div className="food-space">
      <div className="wrap listing">
        <div className="page-head reveal inview">
          <p className="kicker">{kicker}</p>
          <h1 className="page-title">
            {titleEn}
            {titleBn ? <> <span className="bn">{titleBn}</span></> : null}
          </h1>
        </div>
        <div className="food-grid">
          {products.length ? products.map((product, index) => (
            <ProductCard key={product.id} product={product} index={index}
              priority={false} variant="food" />
          )) : (
            <div className="empty-box"><p className="a">{emptyText}</p></div>
          )}
        </div>
      </div>
      {showRecent ? <FoodRecent /> : null}
    </div>
  );
}
