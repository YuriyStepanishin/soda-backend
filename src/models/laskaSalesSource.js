import { productLookupCtes, productLookupJoins, salesProductGroup } from './laskaProductLookup.js';

// Preserve the sales_laska API columns while resolving the product dictionary
// by code. The CTE stays inline so date and role filters can use sales indexes.
export const laskaSalesSource = `WITH ${productLookupCtes}, sales_laska AS NOT MATERIALIZED (
  SELECT s.id, s.sale_date AS "Дата", s.ta AS "ТА",
         s.store_code AS "Код ТТ", s.store_name AS "ТТ",
         s.product_code AS "Код товара", s.product_name AS "Наименование товара",
         s.quantity AS "Шт", s.amount AS "Сумма", s.price AS "Цена",
         s.invoice_number AS "Номер накладной", s.address AS "Адрес",
         s.purchase_price AS "Цена закупки", s.weight AS "Вес",
         CASE WHEN s.purchase_price > 0 THEN (s.price - s.purchase_price) * s.quantity ELSE 0 END AS "ВМД",
         CASE WHEN s.purchase_price > 0 THEN round((s.price / s.purchase_price - 1) * 100, 1) ELSE 0 END AS "%% націнки",
         a.route AS "Маршрут", a.department AS "Відділ",
         p.manufacturer AS "Виробник", p.tm AS "ТМ", ${salesProductGroup} AS "Група",
         p.subgroup AS "Підгрупа", p.packaging AS "Фасовка", s.created_at
  FROM public.sales s
  LEFT JOIN public.agents a ON btrim(a.ta) = btrim(s.ta)
  ${productLookupJoins}
)`;
