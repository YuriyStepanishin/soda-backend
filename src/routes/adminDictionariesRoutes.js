import { Router } from 'express';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { ROLES } from '../constants/roles.js';
import { laskaAgentKey } from '../utils/laskaAgentKey.js';
import { resolveSalesTenant, validateSalesTenantHeader } from '../middleware/tenant.js';
import { getPool } from '../db/index.js';
import { salesResponseCache } from '../middleware/salesResponseCache.js';
import { syncProductDictionary, withProductDictionaryTransaction } from '../services/laskaProductDictionarySync.js';

const router = Router();
router.use(validateSalesTenantHeader, authenticate, resolveSalesTenant());
router.use((req, res, next) => {
  if (req.salesTenant !== 'laska') return res.status(403).json({ message: 'Довідники доступні лише для ЛАСКА.' });
  next();
});
const pool = getPool('laska');
const tables = {
  products: { table: 'products', fields: ['product_name', 'manufacturer', 'tm', 'group_name', 'subgroup', 'packaging'], required: ['product_name'] },
  routes: { table: 'sales_routes', fields: ['agent_name', 'route_day', 'stop_order', 'store_code', 'store_name'], required: ['agent_name', 'stop_order', 'store_name'] },
};
const config = (req, res) => {
  const c = Object.hasOwn(tables, req.params.kind) ? tables[req.params.kind] : null;
  if (!c) res.status(404).json({ message: 'Невідомий довідник.' });
  return c;
};
const validate = (c, body, { updating = false } = {}) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Некоректні дані');
  const result = {};
  for (const key of c.fields) {
    const v = body[key];
    if (v === undefined) continue;
    if (key === 'stop_order') {
      // The route editor echoes legacy order values without exposing an order control.
      if (updating && (v == null || String(v).trim() === '' || Number(v) === 0)) continue;
      if (!Number.isInteger(Number(v)) || Number(v) < 1) throw new Error('Порядок має бути додатним цілим числом');
      result[key] = Number(v);
    } else {
      if (v !== null && typeof v !== 'string') throw new Error('Некоректне поле: ' + key);
      result[key] = v === null ? null : v.trim().slice(0, 500);
    }
  }
  for (const key of c.required) {
    if (updating && key === 'stop_order') continue;
    if (!result[key]) throw new Error('Заповніть поле ' + key);
  }
  if (c.table === 'sales_routes') {
    if (body.is_seasonal !== undefined) {
      if (typeof body.is_seasonal !== 'boolean') throw new Error('Некоректне поле: is_seasonal');
      result.is_seasonal = body.is_seasonal;
    }
    const days = ['ПН', 'ВТ', 'СР', 'ЧТ', 'ПТ', 'СБ', 'НД'];
    const parts = String(result.route_day ?? '').split(',').map(x => x.trim()).filter(Boolean);
    if (parts.some(x => !days.includes(x))) throw new Error('Невірний день тижня');
    result.route_day = days.filter(day => parts.includes(day)).join(', ');
  }
  return result;
};
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e.message?.startsWith('Заповніть') || e.message?.startsWith('Некорект') || e.message?.startsWith('Невірний') || e.message?.startsWith('Порядок')) return res.status(400).json({ message: e.message });
    if (e.code === '42703' && req.params.kind === 'routes' && typeof req.body?.is_seasonal === 'boolean') {
      return res.status(409).json({ message: 'Для збереження сезонності потрібно оновити схему довідника маршрутів.' });
    }
    console.error('Dictionary editor:', e);
    res.status(500).json({ message: 'Помилка роботи з довідником.' });
  }
};
function dictionaryScope(table, user, params) {
  if (table !== 'sales_routes') return [];
  // Older LASKA route records may predate the tenant column.
  const conditions = ["COALESCE(to_jsonb(sales_routes)->>'tenant_id', 'LASKA') = 'LASKA'"];
  if (user.role === ROLES.AGENT) {
    const representative = user.representative?.trim();
    if (!representative) return [...conditions, 'FALSE'];
    params.push(representative);
    conditions.push(`${laskaAgentKey('agent_name')} = ${laskaAgentKey('$' + params.length)}`);
  }
  if (user.role === ROLES.SUPERVISOR) {
    const departments = user.departments?.length ? user.departments : [user.department].filter(Boolean);
    params.push(departments);
    conditions.push(`EXISTS (
      SELECT 1 FROM public.agents a
       WHERE ${laskaAgentKey('a.ta')} = ${laskaAgentKey('sales_routes.agent_name')}
         AND a.department = ANY($${params.length}::text[])
    )`);
  }
  return conditions;
}

// Compare the rolling sales window only on demand. Never write from GET or import.
const outsideRoutes = `WITH existing AS MATERIALIZED (SELECT btrim(store_code) code FROM public.sales_routes WHERE tenant_id='LASKA'), candidates AS MATERIALIZED (
 SELECT btrim(s.store_code) code,btrim(s.store_name) title,btrim(s.ta) rep,s.sale_date
 FROM public.sales s
 WHERE lower(s.tenant_id)='laska' AND s.amount>0 AND s.quantity>0
 AND s.sale_date >= (now() AT TIME ZONE 'Europe/Kyiv')::date - 69
 AND s.sale_date <= (now() AT TIME ZONE 'Europe/Kyiv')::date
 AND nullif(btrim(s.store_code),'') IS NOT NULL AND btrim(s.store_code)<>'0'
 AND nullif(btrim(s.store_name),'') IS NOT NULL AND nullif(btrim(s.ta),'') IS NOT NULL
 AND coalesce(nullif(btrim(s.department),''),(SELECT max(btrim(a.department)) FROM public.agents a WHERE a.ta=s.ta),'') <> 'Каса'
), fresh AS MATERIALIZED (
 SELECT DISTINCT ON (code) code,title,rep,sale_date FROM candidates c
 WHERE NOT EXISTS (SELECT FROM existing r WHERE r.code=c.code)
 ORDER BY code,sale_date DESC,rep,title
), routes AS (
 SELECT btrim(agent_name) agent,coalesce('ПТТ-'||substring(upper(btrim(route_code)) from '^ПТТ[ -]+(VIP-[0-9]+|[0-9]+)'),btrim(route_code)) route
 FROM public.sales_routes WHERE tenant_id='LASKA' AND match_status='confirmed'
 AND btrim(route_code) ~ '^(ПТТ[ -]+(VIP-)?[0-9]+|Маршрут +[ЧК]-)'
), owners AS (
 SELECT DISTINCT ON(route) route,agent FROM routes GROUP BY route,agent ORDER BY route,count(*) DESC,agent
), reps AS (
 SELECT f.rep, CASE WHEN count(distinct o.route)=1 THEN min(o.route) END route,
 coalesce(min(o.agent),f.rep) agent FROM (SELECT DISTINCT rep FROM candidates) f
 LEFT JOIN owners o ON f.rep=o.agent OR starts_with(f.rep,o.agent||' ')
 GROUP BY f.rep
)
, available AS (
SELECT 'LASKA' AS tenant_id,r.agent AS agent_name,f.code AS store_code,f.title AS store_name,r.route AS route_code,
 1 AS stop_order,'pending' AS match_status,'SODA_MANUAL_SALES' AS source_file, f.sale_date::date::text AS last_sale, NULL::bigint AS pending_id
FROM fresh f JOIN reps r USING(rep)

UNION ALL
SELECT r.tenant_id,r.agent_name,r.store_code,r.store_name,r.route_code,r.stop_order,r.match_status,r.source_file,
 c.last_sale,r.id
FROM public.sales_routes r JOIN (
 SELECT c.code,p.agent,max(c.sale_date)::date::text last_sale
 FROM candidates c JOIN reps p USING(rep) GROUP BY c.code,p.agent
) c ON c.code=btrim(r.store_code) AND c.agent=btrim(r.agent_name)
WHERE r.tenant_id='LASKA' AND r.source_file='SODA_AUTO_SALES' AND r.match_status='pending'
 AND nullif(btrim(r.route_day),'') IS NULL AND NOT r.is_seasonal
 AND NOT EXISTS (SELECT FROM public.sales_routes x WHERE x.tenant_id=r.tenant_id AND x.id<>r.id AND btrim(x.store_code)=c.code)
)
`;

router.get('/routes/outside', handle(async (req, res) => {
  const params = [];
  const where = dictionaryScope('sales_routes', req.user, params);
  const { rows } = await pool.query(
    outsideRoutes + `SELECT DISTINCT store_code,store_name,agent_name,route_code,last_sale,pending_id IS NOT NULL AS pending
FROM (SELECT tenant_id,agent_name,store_code,store_name,route_code,last_sale,pending_id FROM available
 UNION ALL SELECT 'LASKA',agent,NULL,NULL,NULL,NULL,NULL FROM reps) sales_routes WHERE ` + where.join(' AND ') + ' ORDER BY last_sale DESC,store_code', params);
  const agents = [...new Set(rows.map(row => row.agent_name))];
  res.set('Cache-Control','no-store').json({ agents, rows: rows.filter(row => row.store_code) });
}));

router.post('/routes/outside/add', authorize(ROLES.ADMIN), handle(async (req, res) => {
  const { store_code, agent_name, original_agent } = req.body ?? {};
  if (!original_agent || typeof original_agent !== 'string' || typeof req.body?.is_seasonal !== 'boolean')
    return res.status(409).json({ message: 'Оновіть SODA, щоб відкрити редактор маршруту.' });
  const values = validate(tables.routes, { ...req.body, stop_order: 1 });
  if (!store_code || !agent_name || typeof store_code !== 'string' || typeof agent_name !== 'string')
    return res.status(400).json({ message: 'Виберіть торгову точку.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE public.sales_routes IN SHARE ROW EXCLUSIVE MODE');
    const result = await client.query(
      outsideRoutes + `, selected AS (
 SELECT a.*, CASE WHEN $2=$3 THEN a.route_code ELSE
   (SELECT min(route) FROM reps WHERE agent=$3 HAVING count(DISTINCT route)=1) END AS assigned_route
 FROM available a WHERE a.store_code=$1 AND a.agent_name=$2 AND (a.agent_name=$3 OR EXISTS(SELECT FROM reps WHERE agent=$3))
),
accepted AS (
 UPDATE public.sales_routes r SET source_file='SODA_MANUAL_SALES',updated_at=now(),
 agent_name=$3,store_name=$4,route_day=nullif($5,''),is_seasonal=$6,route_code=s.assigned_route,
 match_status=CASE WHEN $5='' THEN 'pending' ELSE 'confirmed' END
 FROM selected s WHERE r.id=s.pending_id RETURNING r.id
), added AS (
 INSERT INTO public.sales_routes (tenant_id,agent_name,store_code,store_name,route_code,stop_order,match_status,source_file,route_day,is_seasonal)
 SELECT tenant_id,$3,store_code,$4,assigned_route,stop_order,
 CASE WHEN $5='' THEN 'pending' ELSE 'confirmed' END,source_file,nullif($5,''),$6
 FROM selected WHERE pending_id IS NULL RETURNING id
)
SELECT id FROM accepted UNION ALL SELECT id FROM added`, [store_code,original_agent,values.agent_name,values.store_name,values.route_day,values.is_seasonal]);
    await client.query('COMMIT');
    if (!result.rowCount) return res.status(409).json({ message: 'ТТ уже додано або дані змінилися. Оновіть список.' });
    salesResponseCache.invalidate('laska');
    res.status(201).json(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}));

router.get('/:kind/filters', handle(async (req, res) => {
  const c = config(req, res); if (!c) return;
  const allowed = c.fields.filter(f => f !== 'product_name' && f !== 'store_name' && f !== 'stop_order' && f !== 'store_code');
  const options = {};
  const params = [];
  const conditions = dictionaryScope(c.table, req.user, params);
  for (const field of allowed) {
    const limit = c.table === 'products' ? '' : ' LIMIT 1000';
    const where = [...conditions, `NULLIF(trim(${field}), '') IS NOT NULL`].join(' AND ');
    const result = await pool.query(`SELECT DISTINCT ${field} AS value FROM ${c.table} WHERE ${where} ORDER BY value${limit}`, params);
    options[field] = result.rows.map(row => row.value);
  }
  if (c.table === 'sales_routes') options.route_day = ['ПН', 'ВТ', 'СР', 'ЧТ', 'ПТ'];
  res.json(options);
}));
router.get('/:kind', handle(async (req, res) => {
  const c = config(req, res); if (!c) return;
  const q = String(req.query.q || '').trim().slice(0, 120);
  const page = Math.min(100000, Math.max(1, Number.parseInt(req.query.page, 10) || 1));
  const pageSize = req.query.pageSize === '20' ? 20 : 50;
  const params = [];
  const conditions = dictionaryScope(c.table, req.user, params);
  if (c.table === 'sales_routes' && req.query.includeSeasonal !== 'true') {
    conditions.push("to_jsonb(sales_routes)->'is_seasonal' IS DISTINCT FROM 'true'::jsonb");
  }
  if (q) {
    params.push('%' + q + '%');
    conditions.push(c.table === 'products'
      ? '(product_name ILIKE $' + params.length + ')'
      : '(store_name ILIKE $' + params.length + ' OR agent_name ILIKE $' + params.length + ' OR store_code ILIKE $' + params.length + ')');
  }
  const empty = new Set([req.query.empty].flat());
  for (const field of c.fields) {
    if (field === 'product_name' || field === 'store_name' || field === 'stop_order') continue;
    if (c.table === 'products' && empty.has(field)) {
      conditions.push(`NULLIF(trim(${field}), '') IS NULL`);
      continue;
    }
    const value = String(req.query[field] || '').trim().slice(0, 200);
    if (!value) continue;
    if (c.table === 'sales_routes' && field === 'route_day' && value === '__none__') {
      conditions.push("NULLIF(btrim(route_day), '') IS NULL");
      continue;
    }
    params.push(value);
    conditions.push(c.table === 'sales_routes' && field === 'route_day'
      ? "POSITION(',' || $" + params.length + " || ',' IN ',' || replace(" + field + ", ' ', '') || ',') > 0"
      : field + ' = $' + params.length);
  }
  const filter = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const count = await pool.query('SELECT count(*)::int AS total FROM ' + c.table + filter, params);
  const columns = req.user.role === ROLES.ADMIN ? '*' : [
    'id', ...c.fields,
    ...(c.table === 'sales_routes' ? ["to_jsonb(sales_routes)->'is_seasonal' AS is_seasonal"] : []),
  ].join(', ');
  const result = await pool.query(
    'SELECT ' + columns + ' FROM ' + c.table + filter + ' ORDER BY id DESC LIMIT $' + (params.length + 1) + ' OFFSET $' + (params.length + 2),
    [...params, pageSize, (page - 1) * pageSize],
  );
  res.json({ rows: result.rows, total: count.rows[0].total, page });
}));
router.post('/:kind', authorize(ROLES.ADMIN), handle(async (req, res) => {
  const c = config(req, res); if (!c) return;
  const values = validate(c, req.body);
  if (c.table === 'sales_routes' && values.store_code) {
    const match = await pool.query('SELECT 1 FROM sales WHERE store_code = $1 LIMIT 1', [values.store_code]);
    if (!match.rowCount) return res.status(400).json({ message: 'Код ТТ відсутній у базі продажів.' });
  }
  const keys = Object.keys(values);
  const extra = c.table === 'sales_routes' ? ', match_status' : '';
  const extraValue = c.table === 'sales_routes' ? (values.store_code && values.route_day ? ", 'confirmed'" : ", 'pending'") : '';
  const routeExtra = c.table === 'sales_routes' ? 'source_file, ' : '';
  const routeValues = c.table === 'sales_routes' ? "'SODA_ADMIN', " : '';
  const placeholders = keys.map((_, i) => '$' + (i + 1)).join(',');
  const insert = (db) => db.query(
    `INSERT INTO ${c.table} (${routeExtra}${keys.join(',')}${extra})
     VALUES (${routeValues}${placeholders}${extraValue}) RETURNING *`,
    keys.map(key => values[key]),
  );
  const result = c.table === 'products'
    ? await withProductDictionaryTransaction(pool, async client => {
      const inserted = await insert(client);
      await syncProductDictionary(client, [inserted.rows[0].id]);
      return inserted;
    })
    : await insert(pool);
  if (c.table === 'products') salesResponseCache.invalidate('laska');
  res.status(201).json(result.rows[0]);
}));
router.put('/:kind/:id', authorize(ROLES.ADMIN), handle(async (req, res) => {
  const c = config(req, res); if (!c) return;
  const values = validate(c, req.body, { updating: true });
  if (c.table === 'sales_routes' && values.store_code) {
    const match = await pool.query('SELECT 1 FROM sales WHERE store_code = $1 LIMIT 1', [values.store_code]);
    if (!match.rowCount) return res.status(400).json({ message: 'Код ТТ відсутній у базі продажів.' });
  }
  const keys = Object.keys(values);
  const extra = c.table === 'sales_routes' ? ", match_status = '" + (values.store_code && values.route_day ? 'confirmed' : 'pending') + "', updated_at = now()" : '';
  const update = db => db.query('UPDATE ' + c.table + ' SET ' + keys.map((k, i) => k + ' = $' + (i + 1)).join(', ') + extra + ' WHERE id = $' + (keys.length + 1) + ' RETURNING *', [...keys.map(k => values[k]), req.params.id]);
  const result = c.table === 'products'
    ? await withProductDictionaryTransaction(pool, async client => {
      const { rows: [before] } = await client.query('SELECT product_name FROM public.products WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!before) return { rowCount: 0 };
      const updated = await update(client);
      const after = updated.rows[0];
      await syncProductDictionary(client, [after.id], before.product_name !== after.product_name ? before.product_name : null);
      return updated;
    })
    : await update(pool);
  if (!result.rowCount) return res.status(404).json({ message: 'Запис не знайдено.' });
  if (c.table === 'products') salesResponseCache.invalidate('laska');
  res.json(result.rows[0]);
}));
router.delete('/:kind/:id', authorize(ROLES.ADMIN), handle(async (req, res) => {
  const c = config(req, res); if (!c) return;
  const result = await pool.query('DELETE FROM ' + c.table + ' WHERE id = $1 RETURNING id', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ message: 'Запис не знайдено.' });
  res.json({ success: true });
}));
export default router;
