-- LASKA only. Apply once. The optional last three statements seed the latest four weeks.
-- The existing dictionary uses NULL for an unset day and false for the unchecked seasonal switch.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE UNIQUE INDEX IF NOT EXISTS laska_auto_route_store ON public.sales_routes (tenant_id,btrim(store_code)) WHERE source_file='SODA_AUTO_SALES';

CREATE OR REPLACE FUNCTION public.soda_add_missing_sales_routes() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $sync$
BEGIN
 IF current_setting('soda.backfill',true)='on' THEN RETURN NULL; END IF;
 INSERT INTO public.sales_routes(tenant_id,agent_name,store_code,store_name,route_code,stop_order,match_status,source_file)
 WITH candidates AS MATERIALIZED (
 SELECT btrim(s.store_code) code,btrim(s.store_name) title,btrim(s.ta) rep,s.sale_date
 FROM incoming_sales s
 WHERE lower(s.tenant_id)='laska' AND s.amount>0 AND s.quantity>0
 AND s.sale_date <= (now() AT TIME ZONE 'Europe/Kyiv')::date
 AND nullif(btrim(s.store_code),'') IS NOT NULL AND btrim(s.store_code)<>'0'
 AND nullif(btrim(s.store_name),'') IS NOT NULL AND nullif(btrim(s.ta),'') IS NOT NULL
 AND coalesce(nullif(btrim(s.department),''),(SELECT max(btrim(a.department)) FROM public.agents a WHERE a.ta=s.ta),'') <> 'Каса'
), fresh AS MATERIALIZED (
 SELECT DISTINCT ON (code) code,title,rep FROM candidates c
 WHERE NOT EXISTS (SELECT FROM public.sales_routes r WHERE r.tenant_id='LASKA' AND btrim(r.store_code)=c.code)
 ORDER BY code,sale_date DESC,rep,title
), routes AS (
 SELECT btrim(agent_name) agent,coalesce('ПТТ-'||substring(upper(btrim(route_code)) from '^ПТТ[ -]+(VIP-[0-9]+|[0-9]+)'),btrim(route_code)) route
 FROM public.sales_routes WHERE tenant_id='LASKA' AND match_status='confirmed'
 AND btrim(route_code) ~ '^(ПТТ[ -]+(VIP-)?[0-9]+|Маршрут +[ЧК]-)'
), owners AS (
 SELECT DISTINCT ON(route) route,agent FROM routes GROUP BY route,agent ORDER BY route,count(*) DESC,agent
), reps AS (
 SELECT f.rep, CASE WHEN count(distinct o.route)=1 THEN min(o.route) END route,
 coalesce(min(o.agent),f.rep) agent FROM (SELECT DISTINCT rep FROM fresh) f
 LEFT JOIN owners o ON f.rep=o.agent OR starts_with(f.rep,o.agent||' ')
 GROUP BY f.rep
)
SELECT 'LASKA' AS tenant_id,r.agent AS agent_name,f.code AS store_code,f.title AS store_name,r.route AS route_code,
 1 AS stop_order,'pending' AS match_status,'SODA_AUTO_SALES' AS source_file
FROM fresh f JOIN reps r USING(rep)
 ORDER BY store_code
 ON CONFLICT (tenant_id,btrim(store_code)) WHERE source_file='SODA_AUTO_SALES' DO NOTHING;
 RETURN NULL;
END
$sync$;

CREATE OR REPLACE TRIGGER soda_routes_from_sales AFTER INSERT ON public.sales REFERENCING NEW TABLE AS incoming_sales FOR EACH STATEMENT EXECUTE FUNCTION public.soda_add_missing_sales_routes();

CREATE TEMP TABLE route_seed ON COMMIT DROP AS SELECT tenant_id,ta,department,store_code,store_name,sale_date,amount,quantity FROM public.sales WHERE sale_date BETWEEN (now() AT TIME ZONE 'Europe/Kyiv')::date-27 AND (now() AT TIME ZONE 'Europe/Kyiv')::date WITH NO DATA;

CREATE TRIGGER seed_routes AFTER INSERT ON route_seed REFERENCING NEW TABLE AS incoming_sales FOR EACH STATEMENT EXECUTE FUNCTION public.soda_add_missing_sales_routes();

INSERT INTO route_seed SELECT tenant_id,ta,department,store_code,store_name,sale_date,amount,quantity FROM public.sales WHERE sale_date BETWEEN (now() AT TIME ZONE 'Europe/Kyiv')::date-27 AND (now() AT TIME ZONE 'Europe/Kyiv')::date;
COMMIT;
