import { visibleAgent } from '../utils/laskaAgentOptions.js';
import { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../db/index.js';
import { authenticate } from '../middleware/authenticate.js';
import { resolveSalesTenant, validateSalesTenantHeader } from '../middleware/tenant.js';

const router = Router();
const pool = getPool('laska');
const metric = z.enum(['grn','kg','pcs','tt','tt_from_x','tt_from_kg','tt_from_pcs','tt_from_sku','total_sku']);
const scopes = ["Морозиво Ласка","Н/ф Ласка","Салати Кристал","Виробництво","Пресерви","Аква Фрост","Тоннаж","LIMO","LIMO · 4 види вареників"];
const percent = z.number().finite().min(0).max(100);
const commission = z.object({
  agents: z.record(z.string().trim().min(1).max(160), percent),
  supervisor: percent.nullable(),
});
const plan = z.object({
  id: z.uuid(), label: z.string().trim().min(1).max(160),
  scope: z.enum(['', ...scopes]),
  bonusMode: z.enum(['kpi','percent']).optional(),
  bonus: z.number().finite().min(0).max(1e12).nullable(),
  metric, threshold: z.number().finite().min(0).default(0),
  brand: z.string().trim().max(160).default(''),
  displayOrder: z.number().int().min(1).max(10000),
  agentPlans: z.record(z.string().min(1).max(160), z.number().finite().min(0).max(1e12)),
});
router.use(validateSalesTenantHeader, authenticate, resolveSalesTenant(), (req,res,next)=>{
  if(req.salesTenant !== 'laska' || !['admin','manager','supervisor','agent','brand_manager'].includes(req.user.role)) return res.status(403).json({message:'Доступ заборонено'});
  res.set('Cache-Control','no-store');
  next();
});
// Invoices are issued one day ahead. Keep the current month's KPI until midnight in Kyiv.
const kyivDay = `(now() AT TIME ZONE 'Europe/Kyiv')::date`;
const endExclusive = `least(${kyivDay} + 2,
  (date_trunc('month', ${kyivDay}::timestamp) + interval '1 month')::date)`;

// Keep every territory, even when its principal rep has no recent sales.
const rosterSql = `WITH active AS (
 SELECT trim(ta) AS name, max(nullif(trim(department),'')) AS department
 FROM public.sales
 WHERE sale_date >= ${endExclusive} - 28
 AND sale_date < ${endExclusive}
 AND amount > 0 AND nullif(trim(ta),'') IS NOT NULL
 GROUP BY trim(ta)
 HAVING bool_or(coalesce(trim(department),'') <> 'Каса')
), routes AS (
 SELECT 'ПТТ-' || substring(upper(trim(route_code)) from '^ПТТ[ -]+(VIP-[0-9]+|[0-9]+)') AS code,
 trim(agent_name) AS rep, trim(route_code) AS title
 FROM public.sales_routes
), owners AS (
 SELECT DISTINCT ON (code) code, rep FROM routes WHERE code IS NOT NULL AND nullif(rep,'') IS NOT NULL
 GROUP BY code,rep ORDER BY code,count(*) DESC,rep
), territories AS (
 SELECT code, string_agg(distinct title, ' · ' order by title) AS title FROM routes WHERE code IS NOT NULL GROUP BY code
), roster AS (
 SELECT t.code, t.title, (SELECT a.name FROM active a WHERE a.name=o.rep OR starts_with(a.name,o.rep || ' ')
 ORDER BY (a.name=o.rep) DESC,a.name LIMIT 1) AS name
 FROM territories t LEFT JOIN owners o USING(code)
)
SELECT coalesce(a.name,'') AS name,coalesce(a.department,'') AS department,r.code,r.title
FROM roster r FULL JOIN active a USING(name) ORDER BY r.code NULLS LAST,a.name`;

const categorySql = `CASE t.category
  WHEN 'Морозиво Ласка' THEN manufacturer='LASKA' AND group_name='Морозиво та лід'
  WHEN 'Н/ф Ласка' THEN manufacturer='LASKA' AND (group_name='Напівфабрикати' OR tm='Домашня робота')
  WHEN 'Салати Кристал' THEN tm='Кристал' AND subgroup='Овочеві салати'
  WHEN 'Пресерви' THEN tm='Кристал' AND subgroup='Пресерви'
  WHEN 'Аква Фрост' THEN manufacturer='АКВАФРОСТ'
  -- Inferred from the Dec 20 reports for 04/05/07/12/17. Confirm exclusions before payroll.
  WHEN 'Виробництво' THEN tm='Кристал' AND subgroup IN ('Солена й оброблена риба','Соуси та майонез')
    AND product_code NOT IN ('00-Х0501073','00-Х0504037','00-Х0504144','00-Х0505002')
  WHEN 'LIMO · 4 види вареників' THEN product_code IN ('00-Х0505060','000000Ж9609','000000Ц2720','00-Х0506633')
  WHEN 'Макей' THEN manufacturer='MAKEY' OR tm='Макей'
  WHEN 'LIMO' THEN tm='LIMO'
  ELSE true END`;
const outletSql = `WITH dates AS (
 SELECT ${kyivDay} AS today
), products AS (
 SELECT DISTINCT ON (product_code) product_code,tm,manufacturer,group_name,subgroup
 FROM public.products ORDER BY product_code,id DESC
), lines AS MATERIALIZED (
 SELECT s.sale_date,s.store_name,s.store_code,s.product_code,s.weight,s.amount,s.quantity,CASE WHEN p.manufacturer='LIMO' OR s.tm='LIMO' THEN 'LIMO' ELSE p.tm END AS tm,p.manufacturer,p.group_name,p.subgroup
 FROM public.sales s LEFT JOIN products p USING(product_code) CROSS JOIN dates
 WHERE s.ta=$1 AND s.sale_date>=date_trunc('month',today::timestamp)::date-70 AND s.sale_date < ${endExclusive}
), routes AS (
 SELECT store_code,max(store_name) name,string_agg(distinct route_day,', ') days,min(stop_order) pos
 FROM public.sales_routes
 WHERE 'ПТТ-' || substring(upper(trim(route_code)) from '^ПТТ[ -]+(VIP-[0-9]+|[0-9]+)')=$2
 GROUP BY store_code
), amounts AS (
 SELECT store_code,category,
 sum(v) filter(where sale_date<date_trunc('month',today::timestamp)) history,
 sum(v) filter(where sale_date>=date_trunc('month',today::timestamp)) actual
 FROM lines CROSS JOIN dates CROSS JOIN unnest($3::text[]) t(category)
 CROSS JOIN LATERAL (select case when category='Пресерви' then quantity else weight end v) volumes
 WHERE ${categorySql}
 GROUP BY store_code,category
), points AS (SELECT store_code,max(store_name) title FROM lines GROUP BY store_code)
SELECT a.store_code,coalesce(r.name,p.title) name,r.days,
 jsonb_object_agg(category,jsonb_build_array(coalesce(history,0),coalesce(actual,0))) vals
FROM amounts a JOIN points p USING(store_code) LEFT JOIN routes r USING(store_code)
GROUP BY a.store_code,r.name,p.title,r.days,r.pos ORDER BY r.pos,p.title`;

const executionSql = (includeGroups = false) => `WITH dates AS (
 SELECT ${kyivDay} AS today
), products AS (
 SELECT DISTINCT ON (product_code) product_code,tm,manufacturer,group_name,subgroup
 FROM public.products ORDER BY product_code,id DESC
), lines AS MATERIALIZED (
 SELECT s.sale_date,s.store_code,s.product_code,s.weight,s.amount,s.quantity,CASE WHEN p.manufacturer='LIMO' OR s.tm='LIMO' THEN 'LIMO' ELSE p.tm END AS tm,p.manufacturer,p.group_name,p.subgroup
 FROM public.sales s LEFT JOIN products p USING(product_code) CROSS JOIN dates
 WHERE s.ta=$1 AND s.sale_date>=date_trunc('month',today::timestamp)::date AND s.sale_date < ${endExclusive}
), targets AS (
 SELECT id,label,metric,threshold,brand,display_order,coalesce(agent_plans->>$2,agent_plans->>$1)::numeric AS target,
 coalesce(bonus_mode,CASE WHEN kpi_scope='LIMO' THEN 'percent' ELSE 'kpi' END) AS mode,kpi_bonus AS bonus,kpi_scope AS category
 FROM public.laska_plan_targets WHERE agent_plans ? $2 OR agent_plans ? $1
), stores AS (
 SELECT t.id,l.store_code,sum(weight) kg,sum(amount) grn,sum(quantity) pcs,count(distinct product_code) sku
 FROM targets t JOIN lines l ON (t.brand='' OR t.brand=l.tm) AND ${categorySql}
 GROUP BY t.id,l.store_code
)
SELECT t.id,t.label,t.metric,t.target::float8 AS target,t.category AS scope,t.mode AS "bonusMode",t.bonus::float8 AS bonus,
 (SELECT sum(amount)::float8 FROM lines) AS turnover,
 ${includeGroups ? `(SELECT coalesce(jsonb_agg(jsonb_build_object('group', name, 'amount', amount)), '[]'::jsonb)
  FROM (SELECT coalesce(nullif(trim(group_name),''),'Без групи') AS name, sum(amount)::float8 AS amount
        FROM lines GROUP BY 1) grouped) AS "salesGroups",` : ''}
 (SELECT max(sale_date)::date::text FROM lines) AS latest,
 (SELECT (turnover_rates->'agents'->>$1)::float8 FROM public.laska_plan_targets WHERE turnover_rates IS NOT NULL LIMIT 1) AS rate,
 CASE WHEN EXISTS(SELECT 1 FROM lines) THEN coalesce(sum(s.grn),0)::float8 END AS revenue,
 CASE WHEN NOT EXISTS(SELECT 1 FROM lines) THEN NULL ELSE coalesce(CASE t.metric
  WHEN 'kg' THEN sum(s.kg) WHEN 'pcs' THEN sum(s.pcs) WHEN 'grn' THEN sum(s.grn)
  WHEN 'total_sku' THEN (SELECT count(distinct product_code) FROM lines WHERE t.brand='' OR tm=t.brand)
  ELSE count(nullif(trim(s.store_code),'')) FILTER(WHERE CASE t.metric
   WHEN 'tt_from_x' THEN s.grn>=t.threshold WHEN 'tt_from_kg' THEN s.kg>=t.threshold
   WHEN 'tt_from_pcs' THEN s.pcs>=t.threshold WHEN 'tt_from_sku' THEN s.sku>=t.threshold
   ELSE true END) END,0)::float8 END AS actual
FROM targets t LEFT JOIN stores s USING(id)
GROUP BY t.id,t.label,t.metric,t.target,t.threshold,t.display_order,t.brand,t.category,t.mode,t.bonus ORDER BY t.display_order`;

router.get('/dashboard', async (req,res,next) => {
  try {
    const { role, representative, agent_name, departments, department } = req.user;
    if (!['agent','supervisor','admin','manager'].includes(role)) return res.sendStatus(403);
    const own = (representative || agent_name || '').trim().toLowerCase();
    const allowed = (departments?.length ? departments : [department]).filter(Boolean).map(s=>s.trim());
    const {rows: roster} = await pool.query(rosterSql);
    const {rows: keys} = await pool.query('SELECT DISTINCT jsonb_object_keys(agent_plans) AS key FROM public.laska_plan_targets');
    const planned = new Set(keys.map(r=>r.key));
    const seen = new Set();
    const team = roster.filter(r => {
      if (!r.name || !visibleAgent(r.name) || !planned.has(r.code) || seen.has(r.name)) return false;
      if (role==='agent' && r.name.toLowerCase()!==own) return false;
      if (role==='supervisor' && !allowed.includes(r.department.trim())) return false;
      seen.add(r.name);
      return true;
    });
    if (!team.length) return res.json({team:[]});
    const {rows: debt} = await pool.query(`SELECT agent,
      coalesce(sum(balance) filter(where shipped_days>=14),0)::float8 AS overdue,
      coalesce(sum(balance) filter(where shipped_days>=21),0)::float8 AS penalty
      FROM public.laska_receivables WHERE agent=ANY($1::text[]) AND balance>0 AND NOT is_network
      AND ($2::boolean OR department=ANY($3::text[])) GROUP BY agent`,
      [team.map(r=>r.name),role!=='supervisor',allowed]);
    const result=[];
    for (const {code,name} of team) {
      if (req.aborted) return;
      const includeGroups = req.query.groups === '1';
      const {rows} = await pool.query(executionSql(includeGroups),[name,code]);
      const due=debt.find(r=>r.agent===name);
      result.push({code,name,turnover:rows[0]?.turnover??null,
        overdue:due?.overdue??0,penalty:due?.penalty??0,
        ...(includeGroups ? {salesGroups:rows[0]?.salesGroups??null} : {}),
        facts:rows.map(({metric,scope,target,actual})=>({metric,scope,target,actual}))});
    }
    res.json({team:result});
  } catch(error) { next(error); }
});

router.get('/execution', async (req, res) => {
  const { rows } = await pool.query(rosterSql);
  const own = (req.user.representative || req.user.agent_name || '').trim().toLowerCase();
  const roster = req.user.role === 'agent'
    ? rows.filter(a => own && a.name.toLowerCase() === own)
    : rows;
  const { rows: assigned } = await pool.query('SELECT DISTINCT jsonb_object_keys(agent_plans) AS key FROM public.laska_plan_targets');
  const keys = new Set(assigned.map(r => r.key));
  const options = roster.filter(r => visibleAgent(r.name) && (keys.has(r.code) || keys.has(r.name)));
  const selected = options.find(r => (r.code || r.name) === req.query.key) ?? options[0];
  if (req.query.outlets === '1') {
    if (!selected?.name || req.query.key !== (selected.code || selected.name))
      return res.status(403).json({message:'Територія недоступна'});
    const categories = [...scopes.slice(0,7), 'Макей', 'LIMO'];
    const { rows: outlets } = await pool.query(outletSql,[selected.name,selected.code || selected.name,categories]);
    return res.json({ categories, outlets });
  }
  const facts = selected
    ? (await pool.query(executionSql(), [selected.name, selected.code || selected.name])).rows
    : [];
  const financial = ['admin','manager','agent'].includes(req.user.role);
  const rate = financial ? facts[0]?.rate ?? null : null;
  const turnover = facts[0]?.turnover ?? null;
  const latest = facts[0]?.latest ?? null;
  for (const fact of facts) {
    delete fact.rate;
    delete fact.latest;
    delete fact.turnover;
    if (!financial) { delete fact.bonus; delete fact.revenue; }
  }
  res.json({ options, selected: selected?.code || selected?.name || '', facts, rate, turnover, latest, financial });
});

router.get('/agents', async(req,res)=>{
  if(!['admin','manager'].includes(req.user.role)) return res.status(403).json({message:'Доступ заборонено'});
  const {rows}=await pool.query(rosterSql);
  res.json({rows: rows.filter(r => visibleAgent(r.name))});
});
router.get('/', async(req,res)=>{
  const {rows}=await pool.query('SELECT id,label,metric,coalesce(bonus_mode,CASE WHEN kpi_scope=\'LIMO\' THEN \'percent\' ELSE \'kpi\' END) AS "bonusMode",kpi_scope AS scope,kpi_bonus::float8 AS bonus, turnover_rates AS rates,threshold::float8,brand,display_order AS "displayOrder",agent_plans AS "agentPlans" FROM public.laska_plan_targets ORDER BY display_order,id');
  const rates = rows.find(row => row.rates)?.rates ?? { agents: {}, supervisor: null };
  for (const row of rows) delete row.rates;
  if (['admin','manager'].includes(req.user.role)) return res.json({ rows, rates, scopes });
  const { rows: roster } = await pool.query(rosterSql);
  const own = (req.user.representative || req.user.agent_name || '').trim().toLowerCase();
  const visible = req.user.role === 'agent'
    ? roster.filter(a => own && a.name.toLowerCase() === own)
    : roster;
  res.json({ scopes, rows: rows.map(row => {
    const agentPlans = {};
    for (const { code, name } of visible) {
      const key = code || name;
      const value = row.agentPlans[key] ?? (name ? row.agentPlans[name] : undefined);
      if (value !== undefined) agentPlans[req.user.role === 'agent' ? name : key] = value;
    }
    return { ...row, agentPlans };
  }) });
});
router.put('/', async(req,res)=>{
  if(!['admin','manager'].includes(req.user.role)) return res.status(403).json({message:'Редагування доступне керівнику'});
  if (Array.isArray(req.body)) return res.status(409).json({message:'Оновіть сторінку перед збереженням планів і ставок.'});
  const parsed=z.object({rows:z.array(plan).min(1).max(100),rates:commission}).safeParse(req.body);
  if(!parsed.success) return res.status(400).json({message:'Некоректні планові показники'});
  if (parsed.data.rows.some(row => row.bonusMode === 'percent' && row.bonus > 100))
    return res.status(400).json({message:'Ставка у відсотках не може перевищувати 100.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query('LOCK TABLE public.laska_plan_targets IN SHARE ROW EXCLUSIVE MODE');
    await client.query('DELETE FROM public.laska_plan_targets');
    for(const [index,row] of parsed.data.rows.entries()){
      // Store the shared commission schedule once, alongside the first indicator.
      await client.query('INSERT INTO public.laska_plan_targets(id,label,metric,threshold,brand,display_order,agent_plans,kpi_bonus,turnover_rates,kpi_scope,bonus_mode) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10,$11)',[row.id,row.label,row.metric,row.threshold,row.brand,row.displayOrder,JSON.stringify(row.agentPlans),row.bonus,index === 0 ? JSON.stringify(parsed.data.rates) : null,row.scope,row.bonusMode ?? (row.scope==='LIMO' ? 'percent' : 'kpi')]);
    }
    await client.query('COMMIT');
    res.json({success:true});
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
});
export default router;
