import { EcoMateLogo } from "./EcoMateLogo";

/**
 * Footer credit for EcoMate-built templates (Food website, Gur
 * landing): the exact original EcoMate mark — V2 Polished
 * three-leaf "E" from brand/logo/EcoMate_Icon_Final.svg, via
 * EcoMateLogo (same three paths, geometry untouched), brand blue
 * #1446CB on light fields / approved white on dark, NO background
 * tile — beside a small "Designed & Engineered by EcoMate"
 * lockup. Inline styles on purpose: template-scoped CSS
 * (.food-space / .gur-space resets) must not restyle the credit.
 */
export default function EcoMateCredit({ tone = "light" }: { tone?: "light" | "dark" }) {
  const dark = tone === "dark";
  return (
    <a
      href="https://ecomate.bd"
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Designed and engineered by EcoMate"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 10,
        minHeight: 44,
        padding: "4px 6px",
        textDecoration: "none",
        color: dark ? "#f4eee3" : "#031233",
      }}
    >
      <EcoMateLogo
        aria-hidden="true"
        width={26}
        height={26}
        style={{ flexShrink: 0, color: dark ? "#FFFFFF" : "#1446CB" }}
      />
      <span style={{ textAlign: "left", lineHeight: 1.2 }}>
        <span
          style={{
            display: "block",
            fontSize: 8.5,
            fontWeight: 600,
            letterSpacing: "0.22em",
            textTransform: "uppercase",
            opacity: 0.55,
            whiteSpace: "nowrap",
          }}
        >
          Designed &amp; Engineered by
        </span>
        <span
          style={{
            display: "block",
            fontSize: 17,
            fontWeight: 800,
            letterSpacing: "-0.02em",
          }}
        >
          <span style={{ color: dark ? "#5B8CFF" : "#1446CB" }}>Eco</span>
          <span>Mate</span>
        </span>
      </span>
    </a>
  );
}
