-- EcoMate DEC-29 composite-FK prep (Packet 21 batch A). PREP ONLY: not a Prisma
-- migration, never auto-applied. Apply manually on staging first, in file order,
-- only after Boss go + DEC29 scan gate. See README.md in this folder.

-- STEP 4: catalog verification (read-only). Expect: invalid_indexes = 0,
-- unvalidated_fks = 0, composite_fks = 188, unique_indexes = 62.
SELECT (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
        WHERE c.relname LIKE '%\_tenant\_id\_id\_key' AND NOT i.indisvalid) AS invalid_indexes,
       (SELECT count(*) FROM pg_constraint WHERE conname LIKE '%\_tenant\_fkey' AND NOT convalidated) AS unvalidated_fks,
       (SELECT count(*) FROM pg_constraint WHERE conname LIKE '%\_tenant\_fkey') AS composite_fks,
       (SELECT count(*) FROM pg_class WHERE relkind='i' AND relname LIKE '%\_tenant\_id\_id\_key') AS unique_indexes;
SELECT version();
