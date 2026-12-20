/**
 * Model metadata access for DB-less specs (Prisma removal chunk G).
 *
 * Specs used to parse `apps/backend/prisma/schema.prisma` as text.
 * Chunk G deleted that file; the surviving machine-readable model
 * catalogue is the lane-D metadata (`src/common/lane-d-model-metadata.ts`,
 * generated from the schema before deletion):
 *   model    -> [table, fields, relations, uniques]
 *   field    -> [name, column, kind, enumType?, literalDefault?]
 *   relation -> [name, target, isList, fkFields, refFields, relName,
 *                inverseFkFields?, inverseRefFields?]
 * This helper normalises that tuple format for spec assertions.
 */
import { LANE_D_MODELS } from '../common/lane-d-model-metadata';

export interface ModelFieldMeta {
  name: string;
  column: string;
  kind: string;
  enumType: string | null;
  literalDefault: unknown;
}

export interface ModelRelationMeta {
  name: string;
  target: string;
  isList: boolean;
}

export interface ModelMeta {
  name: string;
  table: string;
  fields: ModelFieldMeta[];
  relations: ModelRelationMeta[];
  uniques: string[][];
}

export function allModels(): ModelMeta[] {
  return Object.entries(LANE_D_MODELS).map(([name, model]) => ({
    name,
    table: model[0],
    fields: model[1].map((f) => ({
      name: f[0],
      column: f[1],
      kind: f[2],
      enumType: f[3] ?? null,
      literalDefault: f[4],
    })),
    relations: model[2].map((r) => ({
      name: r[0],
      target: r[1],
      isList: r[2] === 1,
    })),
    uniques: model[3].map((u) => [...u]),
  }));
}

export function modelMeta(name: string): ModelMeta {
  const found = allModels().find((m) => m.name === name);
  if (!found) throw new Error(`model ${name} not found in lane-D metadata`);
  return found;
}

export function fieldMeta(
  model: ModelMeta,
  field: string,
): ModelFieldMeta | undefined {
  return model.fields.find((f) => f.name === field);
}
