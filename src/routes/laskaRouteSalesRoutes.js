import { Router } from 'express';
import { z } from 'zod';
import { ROLES } from '../constants/roles.js';
import { getPool } from '../db/index.js';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { resolveSalesTenant, validateSalesTenantHeader } from '../middleware/tenant.js';
import { laskaAgentKey } from '../utils/laskaAgentKey.js';
import { createTerritorySalesHandler } from './laskaTerritorySales.js';

const router = Router();
const pool = getPool('laska');
const schema = z.object({ agent: z.string().trim().max(200).optional(), department: z.string().trim().max(200).optional(), group: z.string().trim().max(200).optional(), metric: z.enum(['uah','kg']).default('uah'), store: z.string().min(1).max(200).optional(), day: z.enum(['ПН','ВТ','СР','ЧТ','ПТ','СБ','НД']).optional() });
const days = "ARRAY['ПН','ВТ','СР','ЧТ','ПТ','СБ','НД']";
const routeKey = laskaAgentKey('r.agent_name');
const routeDigits = "NULLIF(ltrim(substring(upper(btrim(a.route)) from '^ПТТ[ -]*([0-9]{1,8})$'), '0'), '')";
const territoryRouteCode = `CASE WHEN ${routeDigits} IS NOT NULL
  THEN 'ПТТ-' || lpad(${routeDigits}, greatest(2, length(${routeDigits})), '0') END`;
const scopedRoutes = (tenantCondition, forTerritory = false) => `
SELECT r.id, r.agent_name, r.store_code, r.store_name, r.route_day, r.stop_order,
  r.locality_name, r.is_seasonal, r.updated_at, ${routeKey} AS agent_key,
  COALESCE(team.department,'') AS department${forTerritory ? ', team.route_code' : ''}
FROM public.sales_routes r
LEFT JOIN LATERAL (
 SELECT min(btrim(a.department)) AS department${forTerritory ? `, min(${territoryRouteCode}) AS route_code` : ''} FROM public.agents a
 WHERE ${laskaAgentKey('a.ta')} = ${routeKey}
 AND ($1 <> 'supervisor' OR btrim(a.department) = ANY($3::text[]))
 AND ($4 = '' OR btrim(a.department) = $4)
) team ON true
WHERE ${tenantCondition}
 AND nullif(btrim(r.store_code),'') IS NOT NULL
 AND nullif(btrim(r.agent_name),'') IS NOT NULL
 AND ($1 IN ('admin','manager')
   OR ($1 = 'agent' AND $2 <> '' AND ${routeKey} = ${laskaAgentKey('$2')})
   OR ($1 = 'supervisor' AND team.department IS NOT NULL))
 AND ($4 = '' OR team.department = $4)
 AND ($5 = '' OR ${forTerritory ? 'team.route_code' : routeKey} = $5)`;

const allowed = scopedRoutes("upper(r.tenant_id) = 'LASKA'");
export const allowedTerritory = scopedRoutes("upper(r.tenant_id) = 'LASKA'", true);

const productGroup = "COALESCE(c.grp,n.grp,nullif(btrim(s.product_group_name),''),'Без групи')";
const routeSalesCtes = (byGroup) => `
WITH routes AS MATERIALIZED (${allowed}),
points AS MATERIALIZED (
 SELECT DISTINCT ON (agent_key,store_code,day)
 agent_key,agent_name,department,store_code,store_name,locality_name,is_seasonal,stop_order,day
 FROM routes CROSS JOIN LATERAL unnest(string_to_array(replace(COALESCE(route_day,''),' ',''),',')) AS day
 WHERE day = ANY(${days}) ${byGroup ? 'AND store_code = $8' : ''}
 ORDER BY agent_key,store_code,day,(is_seasonal IS TRUE),stop_order NULLS LAST,updated_at DESC NULLS LAST,id DESC
), keys AS (SELECT DISTINCT agent_key,store_code FROM points),
codes AS (SELECT btrim(product_code) AS code,max(nullif(btrim(group_name),'')) AS grp FROM public.products WHERE nullif(btrim(product_code),'') IS NOT NULL GROUP BY 1),
names AS (SELECT btrim(product_name) AS name,max(nullif(btrim(group_name),'')) AS grp FROM public.products GROUP BY 1),
bounds AS (SELECT date_trunc('week',now() AT TIME ZONE 'Europe/Kyiv')::date AS current_week, (now() AT TIME ZONE 'Europe/Kyiv')::date AS today),
sales AS (
 SELECT k.agent_key,s.store_code,s.sale_date-1 AS dt,
 ${byGroup ? `${productGroup} AS group_name,` : ''}
 sum(CASE WHEN $7='kg' THEN coalesce(s.weight,0) ELSE coalesce(s.amount,0) END) AS amount
 FROM public.sales s JOIN keys k ON k.store_code=s.store_code AND k.agent_key=${laskaAgentKey('s.ta')}
 CROSS JOIN bounds b
 LEFT JOIN codes c ON c.code=btrim(s.product_code)
 LEFT JOIN names n ON n.name=btrim(s.product_name)
 WHERE lower(s.tenant_id)='laska' AND s.sale_date>=b.current_week-69 AND s.sale_date<=b.today+1
 AND lower(${productGroup})<>'ignore'
 AND ($6='' OR ${productGroup}=$6)
 GROUP BY 1,2,3 ${byGroup ? ',4' : ''}
), assigned AS (
 SELECT s.*, chosen.day FROM sales s JOIN LATERAL (
 SELECT p.day FROM points p WHERE p.agent_key=s.agent_key AND p.store_code=s.store_code
 ORDER BY (p.day=(${days})[extract(isodow from s.dt)::int]) DESC,array_position(${days},p.day) LIMIT 1
 ) chosen ON true
), weekly AS (
 SELECT a.agent_key,a.store_code,a.day,((date_trunc('week',a.dt)::date-b.current_week)/7+10)::int AS week_index,
 ${byGroup ? 'a.group_name,' : ''} sum(a.amount) AS amount
 FROM assigned a CROSS JOIN bounds b GROUP BY 1,2,3,4 ${byGroup ? ',5' : ''}
)`;

export const routeSalesSql = `${routeSalesCtes(false)}
SELECT p.*,ARRAY(SELECT coalesce(w.amount,0)::float8 FROM generate_series(0,10) i
 LEFT JOIN weekly w ON w.agent_key=p.agent_key AND w.store_code=p.store_code AND w.day=p.day AND w.week_index=i ORDER BY i) AS weeks
FROM points p ORDER BY p.agent_name,array_position(${days},p.day),p.stop_order NULLS LAST,p.store_name,p.store_code`;

export const routeSalesGroupSql = `${routeSalesCtes(true)},
selected_weekly AS MATERIALIZED (
 SELECT group_name,week_index,amount FROM weekly WHERE day=$9
), detail AS (
 SELECT g.group_name AS name,ARRAY(
   SELECT coalesce(w.amount,0)::float8 FROM generate_series(0,10) i
   LEFT JOIN selected_weekly w ON w.group_name=g.group_name AND w.week_index=i ORDER BY i
 ) AS weeks
 FROM (SELECT DISTINCT group_name FROM selected_weekly) g
)
SELECT b.current_week::text AS "currentWeek",
 COALESCE((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.name) FROM detail d),'[]'::jsonb) AS groups
FROM bounds b`;

router.use(validateSalesTenantHeader, authenticate, resolveSalesTenant(), (req,res,next) => {
 if(req.salesTenant !== 'laska') return res.status(403).json({message:'Звіт доступний для ЛАСКА.'});
 res.set('Cache-Control','no-store'); return next();
});
// Load small permission-scoped filter lists without scanning the sales history.
router.get(['/filters', '/territory/filters'], authorize(ROLES.ADMIN, ROLES.MANAGER, ROLES.SUPERVISOR, ROLES.AGENT), async (req,res,next) => {
 const {role,representative,department,departments}=req.user;
 const scope=[role,representative||'',(departments?.length?departments:[department]).filter(Boolean).map(v=>v.trim())];
 const territory=req.path==='/territory/filters';
 try {
  const agentsSql=territory ? `
    SELECT route_code AS id, route_code AS name, array_agg(DISTINCT department) AS departments
    FROM (
      SELECT ${territoryRouteCode} AS route_code, coalesce(btrim(a.department),'') AS department
      FROM public.agents a
      WHERE $1 IN ('admin','manager')
         OR ($1='supervisor' AND btrim(a.department)=ANY($3::text[]))
         OR ($1='agent' AND $2<>'' AND ${laskaAgentKey('a.ta')}=${laskaAgentKey('$2')})
    ) a WHERE route_code IS NOT NULL GROUP BY 1 ORDER BY 1` :
    `SELECT agent_key AS id,min(agent_name) AS name,array_agg(DISTINCT department) AS departments FROM (${allowed}) a GROUP BY 1 ORDER BY 2`;
  const [{rows:agents},{rows:groups}]=await Promise.all([
    pool.query(agentsSql,territory ? scope : [...scope,'','']),
    pool.query("SELECT DISTINCT btrim(group_name) AS name FROM public.products WHERE nullif(btrim(group_name),'') IS NOT NULL AND lower(btrim(group_name))<>'ignore' UNION SELECT 'Без групи' ORDER BY 1"),
  ]);
  return res.json({agents,groups:groups.map(g=>g.name)});
 } catch(error){return next(error);}
});
router.get('/territory', authorize(ROLES.ADMIN, ROLES.MANAGER, ROLES.SUPERVISOR, ROLES.AGENT),
  createTerritorySalesHandler(pool, allowedTerritory));

router.get(['/', '/groups'], authorize(ROLES.ADMIN,ROLES.MANAGER,ROLES.SUPERVISOR,ROLES.AGENT), async (req,res,next) => {
 const parsed=schema.safeParse(req.query);
 if(!parsed.success) return res.status(400).json({message:'Некоректні фільтри.'});
 const {role,representative,department,departments}=req.user;
 const {agent='',department:filterDepartment='',group='',metric,store,day}=parsed.data;
 const byGroup = req.path === '/groups';
 if(byGroup && (!agent || !store || !day)) return res.status(400).json({message:'Укажіть ТП, торгову точку і день маршруту.'});
 if(filterDepartment && ![ROLES.ADMIN,ROLES.MANAGER].includes(role)) return res.status(403).json({message:'Вибір відділу недоступний.'});
 const scope=[role,representative||'',(departments?.length?departments:[department]).filter(Boolean).map(v=>v.trim())];
 try {
  const {rows:agents}=await pool.query(`SELECT agent_key AS id,min(agent_name) AS name,array_agg(DISTINCT department) AS departments FROM (${allowed}) a GROUP BY 1 ORDER BY 2`,[...scope,'','']);
  if(agent && !agents.some(a=>a.id===agent && (!filterDepartment || a.departments.includes(filterDepartment)))) return res.status(403).json({message:'Маршрут недоступний.'});
  const selected=agent||agents.find(a=>!filterDepartment||a.departments.includes(filterDepartment))?.id||'';
  const params = [...scope,filterDepartment,selected,group,metric];
  if(byGroup){
   const {rows:[details]}=await pool.query(routeSalesGroupSql,[...params,store,day]);
   return res.json(details);
  }
  const [{rows:groups},{rows:period},{rows}]=await Promise.all([
    pool.query("SELECT DISTINCT btrim(group_name) AS name FROM public.products WHERE nullif(btrim(group_name),'') IS NOT NULL AND lower(btrim(group_name))<>'ignore' UNION SELECT 'Без групи' ORDER BY 1"),
    pool.query("SELECT date_trunc('week',now() AT TIME ZONE 'Europe/Kyiv')::date::text AS current_week"),
    selected ? pool.query(routeSalesSql,params) : Promise.resolve({rows:[]}),
  ]);
  return res.json({agents,groups:groups.map(g=>g.name),selectedAgent:selected,metric,currentWeek:period[0].current_week,rows});
 } catch(error){return next(error);}
});
export default router;
