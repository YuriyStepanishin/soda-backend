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
const productGroup = "COALESCE(pn.name, pc.name, NULLIF(BTRIM(s.product_group_name), ''), 'Без групи')";

export const territoryRouteDigits = column =>
  `substring(upper(btrim(${column})) from '^ПТТ[ -]*0*([0-9]{1,8})(?:$|[[:space:](@])')`;

export const territoryRouteCode = digits =>
  `'ПТТ-' || lpad(${digits}, greatest(2, length(${digits})), '0')`;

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
  SELECT r.department, r.route_code, BTRIM(r.store_code) AS store_code, r.locality_name,
         r.is_seasonal IS TRUE AS seasonal, r.updated_at, r.id
  FROM (${allowedRoutes}) r
  WHERE ($8::text IS NULL OR BTRIM(r.store_code) = $8)
), metadata AS MATERIALIZED (
  SELECT store_code, bool_and(seasonal) AS seasonal,
         (array_agg(locality_name ORDER BY updated_at DESC NULLS LAST, id DESC)
           FILTER (WHERE NULLIF(btrim(locality_name), '') IS NOT NULL))[1] AS locality
  FROM points GROUP BY store_code
), roster AS (
  SELECT ${laskaAgentKey('ta')} AS agent_key,
         min(nullif(btrim(department), '')) AS department
  FROM public.agents GROUP BY 1
), product_codes AS (
  SELECT BTRIM(product_code) AS code, MAX(NULLIF(BTRIM(group_name), '')) AS name
  FROM public.products WHERE NULLIF(BTRIM(product_code), '') IS NOT NULL GROUP BY 1
), product_names AS (
  SELECT BTRIM(product_name) AS product_name, MAX(NULLIF(BTRIM(group_name), '')) AS name
  FROM public.products WHERE NULLIF(BTRIM(product_name), '') IS NOT NULL GROUP BY 1
), period_sales AS (
  -- Search each bounded date range once with the sales date index, independently of store estimates.
  SELECT p.year, p.first_day, p.end_day, s.*
  FROM periods p CROSS JOIN LATERAL (
    SELECT btrim(s.store_code) AS store_code, s.store_name, s.id, s.ta, s.sale_date,
           coalesce(nullif(btrim(s.department_name), ''), nullif(btrim(s.department), '')) AS department,
           s.product_name, s.product_code,
           s.product_group_name, s.amount, s.quantity, s.weight
    FROM public.sales s
    WHERE s.sale_date BETWEEN p.first_day AND p.end_day
      -- Canonical tenant IDs preserve PostgreSQL's tenant selectivity estimate.
      AND s.tenant_id = 'laska'
      AND nullif(btrim(s.store_code), '') IS NOT NULL AND ($8::text IS NULL OR btrim(s.store_code) = $8)
    OFFSET 0 -- Keep the indexed date-range scan independent of the scoped route joins.
  ) s
), classified AS (
  SELECT s.*, coalesce(s.department, a.department, '') AS sale_department
  FROM period_sales s LEFT JOIN roster a ON a.agent_key = ${laskaAgentKey('s.ta')}
), scoped AS (
  SELECT s.*, sale_date - CASE WHEN lower(sale_department) = 'каса' THEN 0 ELSE 1 END AS visit_date
  FROM classified s
  WHERE $1 IN ('admin','manager')
     OR ($1 = 'supervisor' AND sale_department = ANY($3::text[]))
     OR ($1 = 'agent' AND $2 <> '' AND ${laskaAgentKey('s.ta')} = ${laskaAgentKey('$2')})
), eligible AS MATERIALIZED (
  SELECT * FROM scoped
  WHERE visit_date >= first_day AND visit_date < end_day
    -- For a selected territory, membership comes only from the scoped route directory.
    -- A semijoin counts each sale once even if an outlet has multiple visit days.
    AND CASE WHEN $5 = '' THEN ($4 = '' OR sale_department = $4)
             ELSE EXISTS (SELECT 1 FROM metadata point WHERE point.store_code = scoped.store_code)
        END
), stores AS MATERIALIZED (
  SELECT DISTINCT ON (store_code) store_code, store_name FROM eligible
  WHERE nullif(btrim(store_name),'') IS NOT NULL
  ORDER BY store_code, sale_date DESC, id DESC
), sales AS (
  SELECT s.store_code, s.year,
         -- The year-to-date chart uses 13-week columns.
         CASE WHEN $7::int = 52 THEN ((EXTRACT(week FROM s.visit_date)::int - 1) / 13) * 13 + 1
              ELSE EXTRACT(week FROM s.visit_date)::int END AS week,
         CASE WHEN $8 IS NOT NULL THEN ${productGroup} END AS group_name,
         SUM(COALESCE(s.amount, 0))::float8 AS uah,
         SUM(COALESCE(s.weight, 0))::float8 AS kg,
         BOOL_OR(COALESCE(s.quantity, 0) > 0) AS active
  FROM eligible s
  LEFT JOIN product_names pn ON pn.product_name = BTRIM(s.product_name)
  LEFT JOIN product_codes pc ON pc.code = BTRIM(s.product_code)
  WHERE lower(${productGroup}) <> 'ignore'
    AND ($6::text = '' OR ${productGroup} = $6)
  GROUP BY 1, 2, 3, 4
)
SELECT last_week AS "lastWeek",
       coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM (
         SELECT route_code AS id, route_code AS name, array_agg(DISTINCT department) AS departments
         FROM points WHERE route_code IS NOT NULL
         GROUP BY route_code
       ) r), '[]'::jsonb) AS routes,
       COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM (
         SELECT t.store_code AS code, t.year, t.week, COALESCE(l.seasonal, false) AS seasonal,
                t.group_name, t.uah, t.kg, t.active,
                COALESCE(NULLIF(BTRIM(s.store_name), ''), t.store_code) AS name,
                BTRIM(l.locality) AS locality
         FROM sales t LEFT JOIN stores s USING (store_code)
          LEFT JOIN metadata l USING (store_code)
       ) r), '[]'::jsonb) AS rows
FROM bounds`;
}

const groupsSql = `
  SELECT DISTINCT BTRIM(group_name) AS name FROM public.products
  WHERE NULLIF(BTRIM(group_name), '') IS NOT NULL AND lower(BTRIM(group_name)) <> 'ignore'
  UNION SELECT 'Без групи' ORDER BY 1`;

const scopeFor = ({ role, representative, department, departments }) => [
  role,
  representative || '',
  (departments?.length ? departments : [department]).filter(Boolean).map(value => value.trim()),
];

export function buildTerritoryFiltersSql(allowedRoutes) {
  return `
    WITH points AS MATERIALIZED (${allowedRoutes}),
    routes AS (
      SELECT route_code AS id, route_code AS name, ARRAY_AGG(DISTINCT department) AS departments
      FROM points WHERE route_code IS NOT NULL GROUP BY route_code
    ),
    localities AS (
      SELECT DISTINCT COALESCE(NULLIF(BTRIM(locality_name), ''), 'Без населеного пункту') AS name,
             route_code AS route, department
      FROM points
    )
    SELECT COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM routes r), '[]'::jsonb) AS routes,
           COALESCE((SELECT jsonb_agg(DISTINCT name ORDER BY name) FROM localities), '[]'::jsonb) AS localities,
           COALESCE((SELECT jsonb_agg(to_jsonb(l) ORDER BY name) FROM localities l), '[]'::jsonb) AS "localityOptions"`;
}

export function createTerritoryFiltersHandler(pool, allowedRoutes) {
  const query = buildTerritoryFiltersSql(allowedRoutes);
  return async (req, res, next) => {
    try {
      const [{ rows: [filters] }, { rows: groups }] = await Promise.all([
        pool.query(query, [...scopeFor(req.user), '', '']),
        pool.query(groupsSql),
      ]);
      return res.json({ ...filters, groups: groups.map(entry => entry.name) });
    } catch (error) {
      return next(error);
    }
  };
}

const matchesTerritoryRoute = (routes, route, department) =>
  routes.some(entry => entry.id === route && (!department || entry.departments.includes(department)));

export function createTerritorySalesHandler(pool, allowedRoutes) {
  const query = buildTerritorySalesSql(allowedRoutes);
  const filterQuery = buildTerritoryFiltersSql(allowedRoutes);

  return async (req, res, next) => {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ message: 'Некоректні фільтри.' });

    const { role } = req.user;
    const { route, department: filterDepartment, group, period, store } = parsed.data;
    const scope = scopeFor(req.user);
    if (filterDepartment && ![ROLES.ADMIN, ROLES.MANAGER].includes(role)
        && (role !== ROLES.SUPERVISOR || !scope[2].includes(filterDepartment))) {
      return res.status(403).json({ message: 'Вибір відділу недоступний.' });
    }

    try {
      if (route && !filterDepartment) {
        const { rows: [filters] } = await pool.query(filterQuery, [...scope, '', '']);
        const departments = filters.routes.find(entry => entry.id === route)?.departments ?? [];
        if (departments.length > 1) {
          return res.status(409).json({ message: 'Цей номер маршруту є в кількох відділах. Виберіть відділ.' });
        }
      }
      const params = [...scope, filterDepartment, route, group, periodWeeks[period], store ?? null];
      if (store) {
        const { rows: [report] } = await pool.query(query, params);
        return res.json({ rows: report.rows });
      }

      const [{ rows: [report] }, { rows: groups }] = await Promise.all([
        pool.query(query, params),
        pool.query(groupsSql),
      ]);
      if (route && !matchesTerritoryRoute(report.routes, route, filterDepartment)) {
        const { rows: [filters] } = await pool.query(filterQuery, [...scope, '', '']);
        if (!matchesTerritoryRoute(filters.routes, route, filterDepartment)) {
          return res.status(403).json({ message: 'Маршрут недоступний.' });
        }
      }
      return res.json({ ...report, groups: groups.map(entry => entry.name) });
    } catch (error) {
      return next(error);
    }
  };
}
