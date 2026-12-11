// Codes are authoritative. A name can disambiguate a repeated code or link a
// legacy row when one side has no code.
export const productLookupCtes = `
  dictionary_names AS (
    SELECT btrim(product_name) AS name, min(nullif(btrim(product_code), '')) AS code, min(id) AS id
    FROM public.products
    WHERE nullif(btrim(product_name), '') IS NOT NULL
    GROUP BY 1 HAVING count(*) = 1
  ),
  dictionary_codes AS (
    SELECT btrim(product_code) AS code,
           CASE WHEN count(*) = 1 THEN min(id) END AS id,
           CASE WHEN count(DISTINCT nullif(btrim(group_name), '')) = 1
                THEN min(nullif(btrim(group_name), '')) END AS group_name
    FROM public.products
    WHERE nullif(btrim(product_code), '') IS NOT NULL
    GROUP BY 1
  )`;

export const productLookupJoins = `
  LEFT JOIN dictionary_codes dc ON dc.code = btrim(s.product_code)
  LEFT JOIN dictionary_names dn ON dc.id IS NULL AND dn.name = btrim(s.product_name)
    AND (dn.code = dc.code OR dn.code IS NULL OR nullif(btrim(s.product_code), '') IS NULL)
  LEFT JOIN public.products p ON p.id = coalesce(dc.id, dn.id)
`;

export const salesProductGroup =
  "coalesce(dc.group_name, nullif(btrim(p.group_name), ''), nullif(btrim(s.product_group_name), ''), 'Без групи')";
