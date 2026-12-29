// Editor widget schemas for THIS theme only (A1 single-source definitions).
import { sectionSchema } from "../../core/schema";
export const auroraWidgets = [
  sectionSchema("aurora-hero", {
    heading: { kind: "text", labelBn: "শিরোনাম", required: true, maxLength: 80 },
    subheading: { kind: "text", labelBn: "উপ-শিরোনাম", maxLength: 140 },
    image: { kind: "image", labelBn: "ছবি" },
  }),
  sectionSchema("aurora-grid", {
    heading: { kind: "text", labelBn: "শিরোনাম", maxLength: 60 },
    columns: { kind: "select", labelBn: "কলাম", options: ["2", "3", "4"], default: "3" },
  }),
  sectionSchema("aurora-promo", {
    text: { kind: "text", labelBn: "অফারের লেখা", required: true, maxLength: 100 },
    color: { kind: "color", labelBn: "রঙ" },
  }),
];
