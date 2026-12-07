WITH docs AS (
  SELECT d.source_row, min(s.store_code) AS code
  FROM public.laska_receivables d
  JOIN public.sales s ON s.invoice_number = d.document_number AND s.sale_date = d.document_date
  WHERE d.store_code IS NULL AND s.tenant_id = 'laska'
  GROUP BY d.source_row
  HAVING count(DISTINCT s.store_code) = 1 AND bool_and(nullif(btrim(s.store_code), '') IS NOT NULL)
)
UPDATE public.laska_receivables d SET store_code = docs.code
FROM docs WHERE d.source_row = docs.source_row AND d.store_code IS NULL;
