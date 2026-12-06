import { z } from 'zod';
import { ROLES } from '../constants/roles.js';
import { laskaAgentKey } from '../utils/laskaAgentKey.js';

const scopeValue = z.string().trim().max(200).default('');
const schema = z.object({
  department: scopeValue,
  agent: scopeValue,
  group: scopeValue,
  period: z.enum(['4', '13', 'ytd']).default('13'),
  store: z.string().trim().min(1).max(200).optional(),
});

const periodWeeks = { '4': 4, '13': 13, ytd: 52 };
const productGroup = "COALESCE(d.codes ->> BTRIM(s.product_code), d.names ->> BTRIM(s.product_name), NULLIF(BTRIM(s.product_group_name), ''), 'Без групи')";

export function buildTerritorySalesSql(allowedRoutes, days) {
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
  SELECT DISTINCT ON (r.agent_key, r.store_code, p.position)
         r.agent_key, r.department, r.store_code, r.store_name, r.locality_name,
         r.is_seasonal IS TRUE AS seasonal, p.position, weekday.day, r.updated_at, r.id
  FROM (${allowedRoutes}) r
  CROSS JOIN LATERAL unnest(string_to_array(replace(COALESCE(r.route_day, ''), ' ', ''), ',')) AS weekday(day)
  CROSS JOIN LATERAL (SELECT array_position(${days}, weekday.day) AS position) p
  WHERE p.position IS NOT NULL
    AND ($8::text IS NULL OR r.store_code = $8)
  ORDER BY r.agent_key, r.store_code, p.position, (r.is_seasonal IS TRUE),
           r.updated_at DESC NULLS LAST, r.id DESC
), route_stores AS (
  SELECT agent_key, store_code, ARRAY_AGG(position ORDER BY position) AS positions,
         CASE WHEN BOOL_OR(lower(department) = 'каса') THEN 0 ELSE 1 END AS sale_date_shift
  FROM points GROUP BY agent_key, store_code
), stores AS (
  SELECT DISTINCT ON (store_code) store_code, store_name, locality_name
  FROM points
  ORDER BY store_code, (NULLIF(BTRIM(locality_name), '') IS NULL), seasonal, updated_at DESC NULLS LAST, id DESC
), product_codes AS (
  SELECT BTRIM(product_code) AS code, MAX(NULLIF(BTRIM(group_name), '')) AS name
  FROM public.products WHERE NULLIF(BTRIM(product_code), '') IS NOT NULL GROUP BY 1
), product_names AS (
  SELECT BTRIM(product_name) AS product_name, MAX(NULLIF(BTRIM(group_name), '')) AS name
  FROM public.products
  WHERE NULLIF(BTRIM(product_name), '') IS NOT NULL
  GROUP BY 1
), product_dictionary AS MATERIALIZED (
  SELECT (SELECT jsonb_object_agg(code, name) FROM product_codes WHERE name IS NOT NULL) AS codes,
         (SELECT jsonb_object_agg(product_name, name) FROM product_names WHERE name IS NOT NULL) AS names
), sales AS (
  SELECT r.agent_key, r.store_code, p.year,
         EXTRACT(week FROM s.sale_date - r.sale_date_shift)::int AS week,
         CASE WHEN EXTRACT(isodow FROM s.sale_date - r.sale_date_shift)::int = ANY(r.positions)
              THEN EXTRACT(isodow FROM s.sale_date - r.sale_date_shift)::int ELSE r.positions[1] END AS position,
         CASE WHEN $8 IS NOT NULL THEN ${productGroup} END AS group_name,
         SUM(COALESCE(s.amount, 0)) AS uah,
         SUM(COALESCE(s.quantity, 0) * COALESCE(s.weight, 0)) AS kg,
         BOOL_OR(COALESCE(s.quantity, 0) > 0) AS active
  FROM periods p
  JOIN public.sales s ON s.sale_date BETWEEN p.first_day AND p.end_day
  JOIN route_stores r ON s.store_code = r.store_code AND ${laskaAgentKey('s.ta')} = r.agent_key
  CROSS JOIN product_dictionary d
  WHERE s.tenant_id = 'laska'
    AND ($8::text IS NULL OR s.store_code = $8)
    AND s.sale_date - r.sale_date_shift >= p.first_day
    AND s.sale_date - r.sale_date_shift < p.end_day
    AND lower(${productGroup}) <> 'ignore'
    AND ($6::text = '' OR ${productGroup} = $6)
  GROUP BY 1, 2, 3, 4, 5, 6
), totals AS (
  SELECT s.store_code AS code, s.year, s.week, route.day, route.seasonal, s.group_name,
         SUM(s.uah)::float8 AS uah, SUM(s.kg)::float8 AS kg, BOOL_OR(s.active) AS active
  FROM sales s
  JOIN points route ON route.agent_key = s.agent_key AND route.store_code = s.store_code
                   AND route.position = s.position
  GROUP BY 1, 2, 3, 4, 5, 6
)
SELECT last_week AS "lastWeek",
       COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM (
         SELECT t.*, COALESCE(NULLIF(BTRIM(s.store_name), ''), t.code) AS name,
                NULLIF(BTRIM(s.locality_name), '') AS locality
         FROM totals t JOIN stores s ON s.store_code = t.code
       ) r), '[]'::jsonb) AS rows
FROM bounds`;
}

const agentsSql = allowedRoutes => `
  SELECT agent_key AS id, MIN(agent_name) AS name, ARRAY_AGG(DISTINCT department) AS departments
  FROM (${allowedRoutes}) routes GROUP BY agent_key ORDER BY name`;

const groupsSql = `
  SELECT DISTINCT BTRIM(group_name) AS name FROM public.products
  WHERE NULLIF(BTRIM(group_name), '') IS NOT NULL AND lower(BTRIM(group_name)) <> 'ignore'
  UNION SELECT 'Без групи' ORDER BY 1`;

export function createTerritorySalesHandler(pool, allowedRoutes, days) {
  const query = buildTerritorySalesSql(allowedRoutes, days);
  const agentQuery = agentsSql(allowedRoutes);

  return async (req, res, next) => {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ message: 'Некоректні фільтри.' });

    const { role, representative, department, departments } = req.user;
    const { agent, department: filterDepartment, group, period, store } = parsed.data;
    if (filterDepartment && ![ROLES.ADMIN, ROLES.MANAGER].includes(role)) {
      return res.status(403).json({ message: 'Вибір відділу недоступний.' });
    }

    const scope = [
      role,
      representative || '',
      (departments?.length ? departments : [department]).filter(Boolean).map(value => value.trim()),
    ];
    try {
      const params = [...scope, filterDepartment, agent, group, periodWeeks[period], store ?? null];
      if (store) {
        const { rows: [report] } = await pool.query(query, params);
        return res.json({ rows: report.rows });
      }

      const [{ rows: agents }, { rows: groups }] = await Promise.all([
        pool.query(agentQuery, [...scope, '', '']),
        pool.query(groupsSql),
      ]);
      if (agent && !agents.some(entry => entry.id === agent && (!filterDepartment || entry.departments.includes(filterDepartment)))) {
        return res.status(403).json({ message: 'Маршрут недоступний.' });
      }
      const { rows: [report] } = await pool.query(query, params);
      return res.json({ ...report, agents, groups: groups.map(entry => entry.name) });
    } catch (error) {
      return next(error);
    }
  };
}
