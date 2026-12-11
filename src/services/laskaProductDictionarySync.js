import { productLookupCtes } from '../models/laskaProductLookup.js';

export async function withProductDictionaryTransaction(pool, change) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Use the same lock as the LASKA sales import and history refresh.
    await client.query('SELECT pg_advisory_xact_lock(73501421, 2)');
    const result = await change(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const fields = `id, btrim(product_name) AS name,
  nullif(btrim(product_code), '') AS code,
  nullif(btrim(manufacturer), '') AS manufacturer,
  nullif(btrim(tm), '') AS tm,
  nullif(btrim(group_name), '') AS group_name,
  nullif(btrim(subgroup), '') AS subgroup,
  nullif(btrim(packaging), '') AS packaging`;

export async function syncProductDictionary(client, ids, previousName = null) {
  if (!ids.length) return { salesRows: 0, historyRows: 0 };

  const args = [ids, previousName?.trim() || null];
  const metadata = `WITH ${productLookupCtes}, meta AS MATERIALIZED (
    SELECT ${fields} FROM public.products WHERE id = ANY($1::bigint[])
  )`;
  const saleCode = "nullif(btrim(s.product_code), '')";
  const matches = `(
    dc.code = ${saleCode} OR
    (NOT EXISTS (
      SELECT 1 FROM dictionary_codes c WHERE c.code = ${saleCode} AND c.id IS NOT NULL
    ) AND (m.code = ${saleCode} OR m.code IS NULL OR ${saleCode} IS NULL)
      AND (btrim(s.product_name) = m.name OR btrim(s.product_name) = $2::text))
  )`;
  const rename = `CASE WHEN $2::text IS NOT NULL AND btrim(s.product_name) = $2 THEN m.name ELSE s.product_name END`;
  const changedName = `($2::text IS NOT NULL AND btrim(s.product_name) = $2 AND s.product_name IS DISTINCT FROM m.name)`;

  const sales = await client.query(`
    ${metadata}
    UPDATE public.sales s SET
      product_name = ${rename}, product_id = m.id,
      manufacturer_name = m.manufacturer, brand_name = m.tm, tm = m.tm,
      product_group_name = m.group_name, product_subgroup_name = m.subgroup,
      packaging = m.packaging, updated_at = now()
    FROM meta m LEFT JOIN dictionary_codes dc ON dc.id = m.id
    WHERE ${matches}
      AND (${changedName} OR
        ROW(s.product_id, s.manufacturer_name, s.brand_name, s.tm, s.product_group_name, s.product_subgroup_name, s.packaging)
        IS DISTINCT FROM ROW(m.id, m.manufacturer, m.tm, m.tm, m.group_name, m.subgroup, m.packaging))
  `, args);
  const history = await client.query(`
    ${metadata}
    UPDATE public.sales_history_daily s SET
      product_name = ${rename},
      manufacturer = m.manufacturer, tm = m.tm, group_name = m.group_name,
      subgroup = m.subgroup, packaging = m.packaging, updated_at = now()
    FROM meta m LEFT JOIN dictionary_codes dc ON dc.id = m.id
    WHERE ${matches}
      AND (${changedName} OR ROW(s.manufacturer, s.tm, s.group_name, s.subgroup, s.packaging)
        IS DISTINCT FROM ROW(m.manufacturer, m.tm, m.group_name, m.subgroup, m.packaging))
  `, args);

  await client.query(`CREATE TABLE IF NOT EXISTS public.soda_data_revision (
    id integer PRIMARY KEY CHECK (id = 1),
    revision bigint NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await client.query(`INSERT INTO public.soda_data_revision (id, revision, updated_at)
    VALUES (1, 1, now()) ON CONFLICT (id) DO UPDATE
    SET revision = public.soda_data_revision.revision + 1, updated_at = now()`);

  return { salesRows: sales.rowCount, historyRows: history.rowCount };
}
