import { visibleAgent } from '../utils/laskaAgentOptions.js';
import { Router } from 'express';
import { z } from 'zod';
import { ROLES } from '../constants/roles.js';
import { getPool } from '../db/index.js';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { resolveSalesTenant, validateSalesTenantHeader } from '../middleware/tenant.js';
import { laskaAgentKey } from '../utils/laskaAgentKey.js';
import { equipmentScope } from '../utils/laskaEquipmentScope.js';

const router = Router();
const pool = getPool('laska');
const seasonalFilters = z.object({
  includeSeasonal: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
});
const querySchema = seasonalFilters.extend({
  date: z.iso.date().refine(date => !date.startsWith('0000-')),
  agent: z.string().trim().max(200).optional(),
  department: z.string().trim().max(200).optional(),
});
const routeAgent = laskaAgentKey('r.agent_name');
const allowedRoutes = `
  FROM public.sales_routes r
  WHERE r.tenant_id = 'LASKA' AND nullif(btrim(r.store_code), '') IS NOT NULL
    AND nullif(btrim(r.store_name), '') IS NOT NULL AND nullif(btrim(r.agent_name), '') IS NOT NULL
    AND ($1 IN ('admin', 'manager')
      OR ($1 = 'agent' AND $2 <> '' AND ${routeAgent} = ${laskaAgentKey('$2')})
      OR ($1 = 'supervisor' AND EXISTS (
        SELECT 1 FROM public.agents a
        WHERE ${laskaAgentKey('a.ta')} = ${routeAgent}
          AND btrim(a.department) = ANY($3::text[])
      )))`;

export const calendarRouteSql = `
  WITH agent_names AS MATERIALIZED (
    SELECT a.ta AS name FROM public.agents a WHERE ${laskaAgentKey('a.ta')} = $4
    UNION
    SELECT r.agent_name AS name FROM public.sales_routes r
    WHERE r.tenant_id = 'LASKA' AND ${routeAgent} = $4
  ), points AS MATERIALIZED (
    SELECT DISTINCT ON (r.store_code)
      'ПТТ-' || substring(upper(trim(r.route_code)) from '^ПТТ[ -]+(VIP-[0-9]+|[0-9]+)') AS territory,
      r.id::text, r.store_code, r.store_name, r.agent_name, r.stop_order, r.locality_name
    ${allowedRoutes}
      AND ($7::boolean OR r.is_seasonal IS DISTINCT FROM TRUE)
      AND ${routeAgent} = $4
      AND $5 = ANY(string_to_array(replace(COALESCE(r.route_day, ''), ' ', ''), ','))
    ORDER BY r.store_code, (r.is_seasonal IS TRUE), r.stop_order NULLS LAST, r.updated_at DESC NULLS LAST, r.id DESC
  ), debts AS (
    SELECT d.store_code, sum(d.balance)::float8 AS debt,
           (sum(d.balance) FILTER (WHERE NOT d.is_network AND d.shipped_days >= 14))::float8 AS due14,
           (sum(d.balance) FILTER (WHERE NOT d.is_network AND d.shipped_days >= 21))::float8 AS due21
    FROM public.laska_receivables d
    JOIN points p USING (store_code)
    WHERE d.balance > 0 AND ${laskaAgentKey('d.agent')} = $4
      AND ($1 <> 'supervisor' OR d.department = ANY($3::text[]))
      AND ($1 <> 'agent' OR d.agent = $2)
    GROUP BY d.store_code
  ), product_groups AS (
    SELECT btrim(product_name) AS name, max(nullif(btrim(group_name), '')) AS group_name
    FROM public.products GROUP BY 1
  ), amounts AS (
    SELECT s.store_code,
           COALESCE(p.group_name, nullif(btrim(s.product_group_name), ''), 'Без групи') AS name,
           sum(COALESCE(s.amount, 0)) / 10 AS average
    FROM public.sales s
    JOIN points r ON r.store_code = s.store_code
    LEFT JOIN product_groups p ON p.name = btrim(s.product_name)
    WHERE s.sale_date >= date_trunc('week', $6::date)::date - 70
      AND s.sale_date < date_trunc('week', $6::date)::date
      AND s.ta = ANY(ARRAY(SELECT name FROM agent_names))
      AND lower(COALESCE(p.group_name, nullif(btrim(s.product_group_name), ''), '')) <> 'ignore'
    GROUP BY s.store_code, 2
  ), average_by_store AS (
    SELECT store_code, sum(average)::float8 AS average,
           jsonb_agg(jsonb_build_object('name', name, 'value', average) ORDER BY average DESC, name) AS groups
    FROM amounts GROUP BY store_code
  )
  SELECT r.*, COALESCE(latest.address, '') AS address, COALESCE(team.department, '') AS department,
         COALESCE(latest.ta, team.ta, r.agent_name) AS history_agent,
         COALESCE(d.debt, 0) AS debt, COALESCE(d.due14, 0) AS due14, COALESCE(d.due21, 0) AS due21,
         (SELECT report_date::text FROM public.laska_receivables_sync WHERE id=1) AS debt_date,
         COALESCE(m.average, 0) AS average, COALESCE(m.groups, '[]'::jsonb) AS groups,
         EXISTS (
           SELECT 1 FROM public.outlet_equipment e
           WHERE ${equipmentScope} AND e.store_code = r.store_code AND e.is_present IS DISTINCT FROM FALSE
         ) AS has_equipment
  FROM points r
  LEFT JOIN debts d USING (store_code)
  LEFT JOIN average_by_store m USING (store_code)
  LEFT JOIN LATERAL (
    SELECT NULLIF(btrim(COALESCE(NULLIF(btrim(s.address), ''), s.outlet_address)), '') AS address, btrim(s.ta) AS ta
    FROM public.sales s WHERE s.store_code = r.store_code AND s.sale_date <= $6::date
      AND s.ta = ANY(ARRAY(SELECT name FROM agent_names))
    ORDER BY s.sale_date DESC, s.id DESC LIMIT 1
  ) latest ON true
  LEFT JOIN LATERAL (
    SELECT btrim(a.department) AS department, btrim(a.ta) AS ta FROM public.agents a
    WHERE ${laskaAgentKey('a.ta')} = $4
      AND ($1 <> 'supervisor' OR btrim(a.department) = ANY($3::text[]))
    ORDER BY a.id LIMIT 1
  ) team ON true
  ORDER BY r.stop_order NULLS LAST, r.store_name, r.store_code`;

const scopeFor = ({ role, representative, department, departments }) => [
  role,
  representative || '',
  (departments?.length ? departments : [department]).filter(Boolean).map(value => value.trim()),
];

const availableAgentsSql = `
  WITH scheduled AS (
    SELECT ${routeAgent} AS id, min(btrim(r.agent_name)) AS name
    ${allowedRoutes}
      AND ($4::boolean OR r.is_seasonal IS DISTINCT FROM TRUE)
    GROUP BY 1
  ), roster AS (
    SELECT ${laskaAgentKey('a.ta')} AS id, min(btrim(a.ta)) AS name
    FROM public.agents a
    WHERE NULLIF(btrim(a.ta), '') IS NOT NULL
      AND ($1 IN ('admin', 'manager')
        OR ($1 = 'agent' AND $2 <> '' AND ${laskaAgentKey('a.ta')} = ${laskaAgentKey('$2')})
        OR ($1 = 'supervisor' AND btrim(a.department) = ANY($3::text[])))
    GROUP BY 1
  ), available AS (
    SELECT id, COALESCE(scheduled.name, roster.name) AS name, scheduled.id IS NOT NULL AS has_route
    FROM scheduled FULL JOIN roster USING (id)
  )
  SELECT r.id, r.name, ARRAY(
    SELECT DISTINCT btrim(a.department)
    FROM public.agents a
    WHERE ${laskaAgentKey('a.ta')} = r.id
      AND NULLIF(btrim(a.department), '') IS NOT NULL
      AND ($1 <> 'supervisor' OR btrim(a.department) = ANY($3::text[]))
    ORDER BY 1
  ) AS departments
  FROM available r ORDER BY r.has_route DESC, r.name, r.id`;

router.use(validateSalesTenantHeader, authenticate, resolveSalesTenant(), (req, res, next) => {
  if (req.salesTenant !== 'laska') return res.status(403).json({ message: 'Календар маршрутів доступний для ЛАСКА.' });
  res.set('Cache-Control', 'no-store');
  return next();
});

router.get('/filters', authorize(ROLES.ADMIN, ROLES.MANAGER, ROLES.SUPERVISOR), async (req, res, next) => {
  const parsed = seasonalFilters.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ message: 'Некоректні параметри календаря.' });
  try {
    const { rows: agents } = await pool.query(availableAgentsSql, [...scopeFor(req.user), parsed.data.includeSeasonal]);
    return res.json({ agents: agents.filter(a => visibleAgent(a.name)) });
  } catch (error) {
    return next(error);
  }
});

router.get('/', authorize(ROLES.ADMIN, ROLES.MANAGER, ROLES.SUPERVISOR, ROLES.AGENT), async (req, res, next) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ message: 'Некоректна дата або параметри маршруту.' });

  const { date, agent, department, includeSeasonal } = parsed.data;
  if (department && ![ROLES.ADMIN, ROLES.MANAGER].includes(req.user.role)) {
    return res.status(403).json({ message: 'Вибір відділу недоступний.' });
  }
  const day = ['НД', 'ПН', 'ВТ', 'СР', 'ЧТ', 'ПТ', 'СБ'][new Date(date + 'T00:00:00Z').getUTCDay()];
  const isWeekend = day === 'СБ' || day === 'НД';
  const scope = scopeFor(req.user);

  try {
    const { rows: allowed } = await pool.query(availableAgentsSql, [...scope, includeSeasonal]);
    const agents = allowed.filter(item => visibleAgent(item.name) && (!department || item.departments.includes(department)));
    const selected = agent ? agents.find(item => item.id === agent) : agents[0];
    if (agent && !selected) return res.status(403).json({ message: 'Цей маршрут недоступний.' });
    const stores = selected && !isWeekend
      ? (await pool.query(calendarRouteSql, [...scope, selected.id, day, date, includeSeasonal])).rows
      : [];
    return res.json({ date, isWeekend, selectedAgent: selected?.id ?? null, agents, stores });
  } catch (error) {
    return next(error);
  }
});

export default router;

