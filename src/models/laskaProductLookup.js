// A product code can identify several dictionary entries. An exact name takes
// precedence, and a renamed product can fall back to a uniquely used code.
export const productLookupCtes = `
  dictionary_names AS (
    SELECT btrim(product_name) AS name, min(id) AS id
    FROM public.products
    WHERE nullif(btrim(product_name), '') IS NOT NULL
    GROUP BY 1 HAVING count(*) = 1
  ),
  dictionary_codes AS (
    SELECT btrim(product_code) AS code, min(id) AS id
    FROM public.products
    WHERE nullif(btrim(product_code), '') IS NOT NULL
    GROUP BY 1 HAVING count(*) = 1
  )`;

export const productLookupJoins = `
  LEFT JOIN dictionary_names dn ON dn.name = btrim(s.product_name)
  LEFT JOIN dictionary_codes dc ON dc.code = btrim(s.product_code) AND dn.id IS NULL
  LEFT JOIN public.products p ON p.id = coalesce(dn.id, dc.id)
`;
