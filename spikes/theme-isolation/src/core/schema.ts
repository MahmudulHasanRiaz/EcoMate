// A1 single-source schema — spike slice. ONE definition per section type;
// editor fields, runtime validator spec and JSON Schema are DERIVED from it,
// so admin/storefront/Rust mirrors cannot drift. Full design (codegen to
// Rust + TS, CI drift gate) is in DESIGN.md; this proves the derivation.

export type FieldKind = "text" | "boolean" | "number" | "color" | "image" | "select";

export interface FieldDef {
  kind: FieldKind;
  labelBn: string;
  required?: boolean;
  maxLength?: number;
  default?: unknown;
  options?: string[];
}

export interface SectionSchemaDef {
  type: string;
  fields: Record<string, FieldDef>;
}

export function sectionSchema(type: string, fields: Record<string, FieldDef>): SectionSchemaDef {
  return { type, fields };
}

export function deriveEditorFields(def: SectionSchemaDef): { key: string; kind: FieldKind; labelBn: string; required: boolean }[] {
  return Object.entries(def.fields).map(([key, f]) => ({
    key, kind: f.kind, labelBn: f.labelBn, required: f.required ?? false,
  }));
}

export function deriveJsonSchema(def: SectionSchemaDef): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, f] of Object.entries(def.fields)) {
    const prop: Record<string, unknown> =
      f.kind === "boolean" ? { type: "boolean" }
      : f.kind === "number" ? { type: "number" }
      : { type: "string" };
    if (f.maxLength) prop.maxLength = f.maxLength;
    if (f.options) prop.enum = f.options;
    properties[key] = prop;
    if (f.required) required.push(key);
  }
  return { type: "object", properties, required, additionalProperties: false };
}
