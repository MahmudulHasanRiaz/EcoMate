// Core data port (stub catalog for the spike). In production this is the
// Rust API; themes receive data, they never fetch tenant data themselves.
export interface Product { slug: string; nameBn: string; price: number; compareAt?: number; rating: number; stock: number }
export const PRODUCTS: Product[] = [
  { slug: "panjabi-1", nameBn: "প্রিমিয়াম পাঞ্জাবি", price: 1450, compareAt: 1950, rating: 4.8, stock: 23 },
  { slug: "saree-1", nameBn: "জামদানি শাড়ি", price: 3850, compareAt: 4600, rating: 4.9, stock: 7 },
  { slug: "kurti-1", nameBn: "কটন কুর্তি", price: 890, rating: 4.6, stock: 41 },
  { slug: "shirt-1", nameBn: "অক্সফোর্ড শার্ট", price: 1150, compareAt: 1450, rating: 4.7, stock: 18 },
  { slug: "tshirt-1", nameBn: "গ্রাফিক টি-শার্ট", price: 550, rating: 4.5, stock: 96 },
  { slug: "pant-1", nameBn: "চিনো প্যান্ট", price: 1290, rating: 4.6, stock: 12 },
];
export function getProduct(slug: string): Product | undefined {
  return PRODUCTS.find((p) => p.slug === slug);
}
