import { z } from 'zod';
import { ROLES } from '../constants/roles.js';
import { laskaAgentKey } from '../utils/laskaAgentKey.js';

const scopeValue = z.string().trim().max(200).default('');
const schema = z.object({
  department: scopeValue,
  route: z.string().trim().regex(/^(?:ПТТ-[0-9]{2,8})?$/u).default(''),
  group: scopeValue,
  period: z.enum(['4', '13', 'ytd']).default('13'),
  store: z.string().trim().min(1).max(200).optional(),
});

const periodWeeks = { '4': 4, '13': 13, ytd: 52 };
const productGroup = "COALESCE(pn.groups ->> BTRIM(s.product_name), pc.groups ->> BTRIM(s.product_code), NULLIF(BTRIM(s.product_group_name), ''), 'Без групи')";

export function buildTerritorySalesSql(allowedRoutes) {
  return `
WITH calendar AS (
  SELECT DATE_TRUNC('week', NOW() AT TIME ZONE 'Europe/Kyiv')::date AS current_week
), bounds AS (
  SELECT GREATEST(0, LEAST(52, (current_week - DATE '2025-12-29') / 7)) AS last_week
  FROM calendar
), periods AS (
  SELECT year, first_monday + 7 * GREATEST(last_week - $7::int, 0) AS first_day,
         first_monday + 7 * last_week AS end_day
  FROM (VALUES (2024, DATE '2024-01-01'), (2025, DATE '2024-12-30'), (2026, DATE '2025-12-29'))
    AS years(year, first_monday)
  CROSS JOIN bounds
  WHERE last_week > 0
), points AS MATERIALIZED (
  SELECT r.agent_key, r.department, BTRIM(r.store_code) AS store_code, r.store_name, r.locality_name,
         r.is_seasonal IS TRUE AS seasonal, r.updated_at, r.id
  FROM (${allowedRoutes}) r
  WHERE ($8::text IS NULL OR BTRIM(r.store_code) = $8)
), route_stores AS (
  SELECT agent_key, store_code, BOOL_AND(seasonal) AS seasonal,
         CASE WHEN BOOL_OR(lower(department) = 'каса') THEN 0 ELSE 1 END AS sale_date_shift
  FROM points GROUP BY agent_key, store_code
), stores AS (
  SELECT DISTINCT ON (store_code) store_code, store_name
  FROM points
  ORDER BY store_code, (NULLIF(BTRIM(store_name), '') IS NULL), updated_at DESC NULLS LAST, id DESC
), localities AS (
  SELECT DISTINCT ON (store_code) store_code, locality_name
  FROM points WHERE NULLIF(BTRIM(locality_name), '') IS NOT NULL
  ORDER BY store_code, updated_at DESC NULLS LAST, id DESC
), product_codes AS MATERIALIZED (
  -- One dictionary lookup per sale; avoid looping over both product catalogs for each sale.
  SELECT jsonb_object_agg(code, name) AS groups FROM (
    SELECT BTRIM(product_code) AS code, MAX(NULLIF(BTRIM(group_name), '')) AS name
    FROM public.products WHERE NULLIF(BTRIM(product_code), '') IS NOT NULL GROUP BY 1
  ) lookup
), product_names AS MATERIALIZED (
  SELECT jsonb_object_agg(product_name, name) AS groups FROM (
    SELECT BTRIM(product_name) AS product_name, MAX(NULLIF(BTRIM(group_name), '')) AS name
    FROM public.products WHERE NULLIF(BTRIM(product_name), '') IS NOT NULL GROUP BY 1
  ) lookup
), period_sales AS MATERIALIZED (
  -- Search each bounded date range once with the sales date index, independently of store estimates.
  SELECT p.year, p.first_day, p.end_day, s.*
  FROM periods p CROSS JOIN LATERAL (
    SELECT s.store_code, s.ta, s.sale_date, s.product_name, s.product_code,
           s.product_group_name, s.amount, s.quantity, s.weight
    FROM public.sales s
    WHERE s.sale_date BETWEEN p.first_day AND p.end_day
      AND lower(s.tenant_id) = 'laska'
      AND ($8::text IS NULL OR s.store_code = $8)
    OFFSET 0 -- Keep the indexed date-range scan independent of the scoped route joins.
  ) s
), sales AS (
  SELECT r.agent_key, r.store_code, s.year,
         EXTRACT(week FROM s.sale_date - r.sale_date_shift)::int AS week,
         r.seasonal,
         CASE WHEN $8 IS NOT NULL THEN ${productGroup} END AS group_name,
         SUM(COALESCE(s.amount, 0)) AS uah,
         SUM(COALESCE(s.weight, 0)) AS kg,
         BOOL_OR(COALESCE(s.quantity, 0) > 0) AS active
  FROM period_sales s
  JOIN route_stores r ON s.store_code = r.store_code AND ${laskaAgentKey('s.ta')} = r.agent_key
  CROSS JOIN product_names pn
  CROSS JOIN product_codes pc
  WHERE s.sale_date - r.sale_date_shift >= s.first_day
    AND s.sale_date - r.sale_date_shift < s.end_day
    AND lower(${productGroup}) <> 'ignore'
    AND ($6::text = '' OR ${productGroup} = $6)
  GROUP BY 1, 2, 3, 4, 5, 6
), totals AS (
  SELECT s.store_code AS code, s.year, s.week, s.seasonal, s.group_name,
         SUM(s.uah)::float8 AS uah, SUM(s.kg)::float8 AS kg, BOOL_OR(s.active) AS active
  FROM sales s
  GROUP BY 1, 2, 3, 4, 5
)
SELECT last_week AS "lastWeek",
       COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM (
         SELECT t.*, COALESCE(NULLIF(BTRIM(s.store_name), ''), t.code) AS name,
                BTRIM(l.locality_name) AS locality
         FROM totals t JOIN stores s ON s.store_code = t.code
         LEFT JOIN localities l ON l.store_code = t.code
       ) r), '[]'::jsonb) AS rows
FROM bounds`;
}

const routesSql = allowedRoutes => `
  SELECT route_code AS id, route_code AS name, ARRAY_AGG(DISTINCT department) AS departments
  FROM (${allowedRoutes}) scoped WHERE route_code IS NOT NULL GROUP BY route_code
  ORDER BY substring(route_code from '[0-9]+$')::int, route_code`;

const groupsSql = `
  SELECT DISTINCT BTRIM(group_name) AS name FROM public.products
  WHERE NULLIF(BTRIM(group_name), '') IS NOT NULL AND lower(BTRIM(group_name)) <> 'ignore'
  UNION SELECT 'Без групи' ORDER BY 1`;

export function createTerritorySalesHandler(pool, allowedRoutes) {
  const query = buildTerritorySalesSql(allowedRoutes);
  const routesQuery = routesSql(allowedRoutes);

  return async (req, res, next) => {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ message: 'Некоректні фільтри.' });

    const { role, representative, department, departments } = req.user;
    const { route, department: filterDepartment, group, period, store } = parsed.data;
    if (filterDepartment && ![ROLES.ADMIN, ROLES.MANAGER].includes(role)) {
      return res.status(403).json({ message: 'Вибір відділу недоступний.' });
    }

    const scope = [
      role,
      representative || '',
      (departments?.length ? departments : [department]).filter(Boolean).map(value => value.trim()),
    ];
    try {
      const params = [...scope, filterDepartment, route, group, periodWeeks[period], store ?? null];
      if (store) {
        const { rows: [report] } = await pool.query(query, params);
        return res.json({ rows: report.rows });
      }

      const [{ rows: routes }, { rows: groups }] = await Promise.all([
        pool.query(routesQuery, [...scope, '', '']),
        pool.query(groupsSql),
      ]);
      if (route && !routes.some(entry => entry.id === route && (!filterDepartment || entry.departments.includes(filterDepartment)))) {
        return res.status(403).json({ message: 'Маршрут недоступний.' });
      }
      const { rows: [report] } = await pool.query(query, params);
      return res.json({ ...report, routes, groups: groups.map(entry => entry.name) });
    } catch (error) {
      return next(error);
    }
  };
}
