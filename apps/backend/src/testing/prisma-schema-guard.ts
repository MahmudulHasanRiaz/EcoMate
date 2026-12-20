import { allModels } from './model-metadata';

/**
 * A delegate-query-shape guard for UNIT tests.
 *
 * Why this exists (production incident 2026-10-21): the scanner's
 * "Process return" resolve crashed with
 * `Unknown field 'image' for select statement on model 'Product'` — a 500 on
 * a live flow — because the shared item include selected a scalar `image`
 * from Product (Product only has `images`). The unit tests never caught it
 * because a hand-rolled mock accepts ANY select: it never validates
 * the query against the model catalogue.
 *
 * `withSchemaValidation(prismaMock)` wraps every mocked delegate so the
 * query shape is checked against the REAL model metadata BEFORE the
 * mock returns. An invalid field now fails the test instead of
 * shipping a 500.
 *
 * Chunk G: schema.prisma is deleted; the catalogue is the lane-D model
 * metadata (see model-metadata.ts). Enum-typed fields are scalars here
 * (the old schema-text parser missed them, false-positiving selects).
 *
 * It is deliberately a metadata-level check (no database needed), so it
 * runs everywhere: unit tests, CI, and any environment without a DB.
 */

export interface SchemaModel {
  name: string;
  /** Scalar fields (columns). */
  scalars: Set<string>;
  /** Relation fields → the model they point at. */
  relations: Map<string, string>;
}

export function parseModelMetadata(): Map<string, SchemaModel> {
  const models = new Map<string, SchemaModel>();
  for (const model of allModels()) {
    models.set(model.name, {
      name: model.name,
      scalars: new Set(model.fields.map((f) => f.name)),
      relations: new Map(model.relations.map((r) => [r.name, r.target])),
    });
  }
  return models;
}

function relationTarget(
  models: Map<string, SchemaModel>,
  model: SchemaModel,
  field: string,
): string | null {
  return model.relations.get(field) ?? null;
}

/** Throws Prisma's own wording when a selected/included field is unknown. */
export function validatePrismaArgs(
  models: Map<string, SchemaModel>,
  modelName: string,
  args: any,
): void {
  const model = models.get(modelName);
  if (!model || !args) return;

  const walkSelect = (owner: SchemaModel, select: any, ownerName: string) => {
    if (!select || typeof select !== 'object') return;
    for (const [field, raw] of Object.entries(select)) {
      const value = raw as any;
      if (owner.scalars.has(field) || owner.relations.has(field)) {
        const target = relationTarget(models, owner, field);
        if (target && value && typeof value === 'object') {
          const targetModel = models.get(target);
          if (!targetModel) continue;
          walkSelect(targetModel, value.select, target);
          walkInclude(targetModel, value.include, target);
        }
        continue;
      }
      throw new Error(
        `Unknown field \`${field}\` for select statement on model \`${ownerName}\`.`,
      );
    }
  };

  const walkInclude = (owner: SchemaModel, include: any, ownerName: string) => {
    if (!include || typeof include !== 'object') return;
    for (const [field, raw] of Object.entries(include)) {
      const value = raw as any;
      const target = relationTarget(models, owner, field);
      if (!target) {
        if (owner.scalars.has(field)) {
          throw new Error(
            `Unknown field \`${field}\` for include statement on model \`${ownerName}\`.`,
          );
        }
        throw new Error(
          `Unknown field \`${field}\` for include statement on model \`${ownerName}\`.`,
        );
      }
      const targetModel = models.get(target);
      if (!targetModel || !value || typeof value !== 'object') continue;
      walkSelect(targetModel, value.select, target);
      walkInclude(targetModel, value.include, target);
    }
  };

  walkSelect(model, args.select, modelName);
  walkInclude(model, args.include, modelName);
}

/**
 * Wrap a hand-rolled delegate mock so every query is validated against
 * the real model metadata. The mock functions keep their identity (and
 * therefore their call history) — only the implementation is wrapped.
 */
export function withSchemaValidation<T extends Record<string, any>>(
  prisma: T,
): T {
  const models = parseModelMetadata();
  for (const [delegate, methods] of Object.entries(prisma)) {
    if (delegate.startsWith('$')) continue;
    if (!methods || typeof methods !== 'object') continue;
    const modelName = delegate.charAt(0).toUpperCase() + delegate.slice(1);
    if (!models.has(modelName)) continue;
    for (const method of Object.keys(methods)) {
      const fn = (methods as any)[method];
      if (typeof fn !== 'function') continue;
      if (
        typeof fn.getMockImplementation !== 'function' ||
        typeof fn.mockImplementation !== 'function'
      ) {
        continue;
      }
      const original = fn.getMockImplementation();
      fn.mockImplementation(async (...args: any[]) => {
        validatePrismaArgs(models, modelName, args[0]);
        return original ? await original(...args) : undefined;
      });
    }
  }
  return prisma;
}
