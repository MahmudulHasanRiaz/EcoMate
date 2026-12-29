import { sectionSchema } from "../../core/schema";
export const bazaarWidgets = [
  sectionSchema("bazaar-rail", {
    heading: { kind: "text", labelBn: "শিরোনাম", maxLength: 60 },
  }),
  sectionSchema("bazaar-list", {
    heading: { kind: "text", labelBn: "শিরোনাম", maxLength: 60 },
    showRating: { kind: "boolean", labelBn: "রেটিং দেখান", default: true },
  }),
  sectionSchema("bazaar-deal", {
    text: { kind: "text", labelBn: "ডিলের লেখা", required: true, maxLength: 100 },
    endsAt: { kind: "text", labelBn: "শেষ সময়" },
  }),
];
