import { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../db/index.js';
import { authenticate } from '../middleware/authenticate.js';
import { resolveSalesTenant, validateSalesTenantHeader } from '../middleware/tenant.js';

const router = Router();
const pool = getPool('laska');
const metric = z.enum(['grn','kg','pcs','tt','tt_from_x','tt_from_kg','tt_from_pcs','tt_from_sku','total_sku']);
const plan = z.object({
  id: z.uuid(), label: z.string().trim().min(1).max(160),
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
// Keep every territory, even when its principal rep has no recent sales.
const rosterSql = `WITH active AS (
 SELECT trim(ta) AS name, max(nullif(trim(department),'')) AS department
 FROM public.sales
 WHERE sale_date >= (now() AT TIME ZONE 'Europe/Kyiv')::date - 27
 AND sale_date < (now() AT TIME ZONE 'Europe/Kyiv')::date + 1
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

router.get('/agents', async(req,res)=>{
  if(!['admin','manager'].includes(req.user.role)) return res.status(403).json({message:'Доступ заборонено'});
  const {rows}=await pool.query(rosterSql);
  res.json({rows});
});
router.get('/', async(req,res)=>{
  const {rows}=await pool.query('SELECT id,label,metric,threshold::float8,brand,display_order AS "displayOrder",agent_plans AS "agentPlans" FROM public.laska_plan_targets ORDER BY display_order,id');
  if (['admin','manager'].includes(req.user.role)) return res.json({ rows });
  const { rows: roster } = await pool.query(rosterSql);
  const own = (req.user.representative || req.user.agent_name || '').trim().toLowerCase();
  const visible = req.user.role === 'agent'
    ? roster.filter(a => own && a.name.toLowerCase() === own)
    : roster;
  res.json({ rows: rows.map(row => {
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
  const parsed=z.array(plan).max(100).safeParse(req.body);
  if(!parsed.success) return res.status(400).json({message:'Некоректні планові показники'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query('DELETE FROM public.laska_plan_targets');
    for(const row of parsed.data){
      await client.query('INSERT INTO public.laska_plan_targets(id,label,metric,threshold,brand,display_order,agent_plans) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',[row.id,row.label,row.metric,row.threshold,row.brand,row.displayOrder,JSON.stringify(row.agentPlans)]);
    }
    await client.query('COMMIT');
    res.json({success:true});
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
});
export default router;
