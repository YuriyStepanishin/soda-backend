import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouteHistoryPlan, getFastRouteHistory } from '../src/models/laskaRouteHistoryModel.js';
const query = { view: 'details-batch', period: '4weeks', asOfDate: '2026-12-28', storeCodes: 'A,B', groupingFields: 'group,subgroup,tm,packing', department: 'D' };
test('batch scope uses parameterized store codes and authenticated filters', () => {
  const plan = createRouteHistoryPlan({ query: {...query, ta: 'other'}, user: { role:'agent', representative:'own' }});
  assert.match(plan.details.sql, /s\.store_code = ANY/);
  assert.ok(plan.details.params.some(p => Array.isArray(p) && p.join(',') === 'A,B'));
  assert.ok(plan.details.params.some(p => Array.isArray(p) && p.join(',') === 'own'));
  assert.ok(!plan.details.params.flat().includes('other'));
  const denied = createRouteHistoryPlan({query, user:{role:'supervisor', departments:['different']}});
  assert.match(denied.details.sql, /FALSE/);
  for (const storeCodes of ['', Array.from({length:26}, (_, i) => String(i)).join(','), ['A','B']]) {
    assert.throws(() => createRouteHistoryPlan({query:{...query, storeCodes}}), /storeCodes/);
  }
});
test('batch aggregates only requested stores and makes one shared catalog query', async () => {
  const row = {store_code:'A', store_name:'Shop', product_name:'P', product:'P', product_code:'p', start_date:'2026-12-21', year:2026, period_number:52, quantity:'2', amount:'30', weight:'1', group:'g', subgroup:'s', tm:'t', packing:'p'};
  const catalog = [{group:'g', subgroup:'s', tm:'t', packing:'p'},{group:'g2', subgroup:'s', tm:'t', packing:'p'}];
  let queries=0;
  const pool={query:async sql => {queries++;return {rows:sql.includes('FROM public.products')?catalog:[row]};}};
  const batch = await getFastRouteHistory({pool, query});
  assert.equal(queries,2);
  assert.deepEqual(batch.stores.map(s=>[s.code,s.hasHistory,s.items.length]), [['A',true,1],['B',false,0]]);
  assert.equal(batch.catalogItems.length,2);
  const single = await getFastRouteHistory({pool,query:{...query, view:'details',storeCode:'A',storeCodes:undefined}});
  assert.equal(single.stores[0].items.length,2);
  assert.equal(single.stores[0].items[0].amount,30);
});
