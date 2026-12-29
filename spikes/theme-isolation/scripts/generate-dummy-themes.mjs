// Generates N dummy themes at REAL size (home/product/checkout pages,
// sections, CSS module, client component) so bundle/build measurement is
// not trivial. Dummy themes are gitignored and deleted after measurement.
//   node scripts/generate-dummy-themes.mjs 100
//   node scripts/generate-dummy-themes.mjs --clean
import { mkdirSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const themesDir = join(root, "src/themes");

if (process.argv[2] === "--clean") {
  for (const d of readdirSync(themesDir)) {
    if (d.startsWith("dummy-")) rmSync(join(themesDir, d), { recursive: true, force: true });
  }
  console.log("dummy themes removed");
  process.exit(0);
}

const n = Number(process.argv[2] ?? 100);
// Deterministic pseudo-random so runs are comparable.
let seed = 42;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const hue = () => Math.floor(rnd() * 360);

for (let i = 1; i <= n; i++) {
  const id = `dummy-${String(i).padStart(3, "0")}`;
  const dir = join(themesDir, id);
  mkdirSync(join(dir, "pages"), { recursive: true });
  mkdirSync(join(dir, "sections"), { recursive: true });
  const h = hue();
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    id, version: "1.0.0", nameBn: `ডামি ${i}`,
    pages: ["home", "product", "checkout"],
    sections: [{ type: `${id}-hero`, label: "হিরো" }, { type: `${id}-grid`, label: "গ্রিড" }],
    checkout: { mode: "page" }, budgets: { jsGzipKb: 170, cssGzipKb: 50 },
  }, null, 2) + "\n");

  // CSS module at real theme size (~6-8KB raw, unique values per theme).
  const css = [
    `.root{--ink:hsl(${h} 40% 16%);--accent:hsl(${h} 75% 45%);--soft:hsl(${h} 80% 95%);font-family:system-ui,sans-serif;color:var(--ink);margin:0 auto;max-width:${1040 + (i % 7) * 40}px;padding:0 16px 64px}`,
    `.topbar{display:flex;justify-content:space-between;align-items:center;padding:14px 0;border-bottom:1px solid hsl(${h} 60% 88%);position:sticky;top:0;background:#fff;z-index:5}`,
    `.brand{font-size:${20 + (i % 5)}px;font-weight:800;color:var(--accent)}`,
    `.hero{padding:${36 + (i % 9) * 4}px 0;text-align:${i % 2 ? "left" : "center"}}`,
    `.hero h1{font-size:${34 + (i % 6) * 3}px;line-height:1.15;margin:0 0 12px}`,
    `.cta{display:inline-block;background:var(--accent);color:#fff;padding:14px 26px;border-radius:${4 + (i % 5) * 3}px;font-weight:700;text-decoration:none;min-height:48px}`,
    `.grid{display:grid;grid-template-columns:repeat(${2 + (i % 3)},1fr);gap:${12 + (i % 5) * 3}px;padding:24px 0}`,
    `.card{border:1px solid hsl(${h} 40% 88%);border-radius:${6 + (i % 4) * 4}px;padding:14px;text-decoration:none;color:inherit;display:block;background:#fff}`,
    `.cardArt{aspect-ratio:1;border-radius:8px;background:linear-gradient(${120 + (i % 90)}deg,hsl(${h} 80% 88%),hsl(${(h + 40) % 360} 80% 94%));margin-bottom:10px}`,
    `.field{display:block;margin-bottom:16px}.field input{display:block;width:100%;min-height:48px;padding:10px 12px;border:1px solid hsl(${h} 30% 78%);border-radius:8px;font-size:16px;margin-top:6px}`,
    `.error{color:#b91c1c;font-size:14px}`,
    `@media(max-width:760px){.grid{grid-template-columns:repeat(2,1fr)}.hero h1{font-size:28px}}`,
    ...Array.from({ length: 90 }, (_, k) =>
      `.s${k}{padding:${(k * 7 + i) % 23}px;margin:${(k * 5 + i) % 17}px;border-radius:${(k + i) % 19}px;background:hsl(${(h + k * 3) % 360} ${40 + (k % 40)}% ${88 + (k % 10)}%);font-size:${13 + (k % 7)}px;line-height:1.${3 + (k % 6)}}`),
  ].join("\n") + "\n";
  writeFileSync(join(dir, "theme.module.css"), css);

  // Client component at real size: carousel state + unique data table.
  const slides = Array.from({ length: 12 }, (_, k) =>
    `  { title: "স্লাইড ${i}-${k + 1}", text: "থিম ${i} অফার ${k + 1}: সারা দেশে ডেলিভারি, ক্যাশ অন ডেলিভারি সুবিধা।", hue: ${(h + k * 17) % 360} },`).join("\n");
  writeFileSync(join(dir, "sections/Carousel.tsx"), `"use client";
import { useEffect, useState } from "react";
import styles from "../theme.module.css";
const SLIDES = [
${slides}
];
export function Carousel${i}() {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    const t = setInterval(() => setIndex((v) => (v + 1) % SLIDES.length), ${3500 + (i % 5) * 400});
    return () => clearInterval(t);
  }, [paused]);
  const slide = SLIDES[index];
  return (
    <section className={styles.hero} onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
      <h1>{slide.title}</h1>
      <p>{slide.text}</p>
      <div role="tablist" aria-label="স্লাইড">
        {SLIDES.map((s, k) => (
          <button key={s.title} type="button" aria-selected={k === index} onClick={() => setIndex(k)} style={{ width: 44, height: 44 }}>{k + 1}</button>
        ))}
      </div>
    </section>
  );
}
`);

  writeFileSync(join(dir, "sections/Grid.tsx"), `import Link from "next/link";
import { PRODUCTS } from "../../../core/catalog";
import { Price, RatingStars } from "../../../shared/primitives";
import styles from "../theme.module.css";
export function Grid${i}() {
  return (
    <div className={styles.grid}>
      {PRODUCTS.map((p) => (
        <Link key={p.slug} className={styles.card} href={\`/products/\${p.slug}\`}>
          <div className={styles.cardArt} aria-hidden />
          <RatingStars rating={p.rating} />
          <h3>{p.nameBn}</h3>
          <Price amount={p.price} compareAt={p.compareAt} />
        </Link>
      ))}
    </div>
  );
}
`);

  writeFileSync(join(dir, "pages/Home.tsx"), `import styles from "../theme.module.css";
import { Carousel${i} } from "../sections/Carousel";
import { Grid${i} } from "../sections/Grid";
export default function Home() {
  return (
    <main className={styles.root} data-theme="${id}">
      <header className={styles.topbar}><span className={styles.brand}>ডামি স্টোর ${i}</span><nav>হোম · শপ · কার্ট</nav></header>
      <Carousel${i} />
      <Grid${i} />
    </main>
  );
}
`);
  writeFileSync(join(dir, "pages/Product.tsx"), `import Link from "next/link";
import { getProduct } from "../../../core/catalog";
import { Price, QtyStepper, RatingStars } from "../../../shared/primitives";
import styles from "../theme.module.css";
export default function Product({ slug }: { slug: string }) {
  const p = getProduct(slug);
  if (!p) return <main className={styles.root} data-theme="${id}"><h1>পণ্য পাওয়া যায়নি</h1></main>;
  return (
    <main className={styles.root} data-theme="${id}">
      <header className={styles.topbar}><span className={styles.brand}>ডামি স্টোর ${i}</span></header>
      <div className={styles.cardArt} style={{ height: 300 }} aria-hidden />
      <h1>{p.nameBn}</h1>
      <RatingStars rating={p.rating} />
      <p><Price amount={p.price} compareAt={p.compareAt} /></p>
      <QtyStepper max={p.stock} />
      <p><Link className={styles.cta} href="/checkout">অর্ডার করুন</Link></p>
    </main>
  );
}
`);
  writeFileSync(join(dir, "pages/Checkout.tsx"), `"use client";
import { useCheckout } from "../../../core/use-checkout";
import styles from "../theme.module.css";
export default function Checkout() {
  const { state, setField, submit } = useCheckout();
  if (state.status === "placed") return <main className={styles.root} data-theme="${id}"><h1>ধন্যবাদ! অর্ডার নম্বর {state.orderId}</h1></main>;
  return (
    <main className={styles.root} data-theme="${id}">
      <h1>চেকআউট</h1>
      <form onSubmit={(e) => { e.preventDefault(); void submit().catch(() => {}); }}>
        <label className={styles.field}>নাম<input value={state.fields.name} onChange={(e) => setField("name", e.target.value)} />{state.errors.name ? <span className={styles.error}>{state.errors.name}</span> : null}</label>
        <label className={styles.field}>মোবাইল<input value={state.fields.phone} onChange={(e) => setField("phone", e.target.value)} inputMode="tel" />{state.errors.phone ? <span className={styles.error}>{state.errors.phone}</span> : null}</label>
        <label className={styles.field}>ঠিকানা<input value={state.fields.address} onChange={(e) => setField("address", e.target.value)} />{state.errors.address ? <span className={styles.error}>{state.errors.address}</span> : null}</label>
        <button className={styles.cta} type="submit" disabled={state.status === "submitting"}>অর্ডার নিশ্চিত করুন</button>
      </form>
    </main>
  );
}
`);
}
console.log(`generated ${n} dummy theme(s)`);
