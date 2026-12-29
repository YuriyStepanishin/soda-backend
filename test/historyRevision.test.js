import test from 'node:test';
import assert from 'node:assert/strict';
import {getLaskaHistoryChanges} from '../src/models/laskaHistoryRevisionModel.js';
const pool = rows => ({query: async sql => ({rows:sql.includes('to_regclass')?[{table_name:'soda_history_changes'}]:rows})});
test('only affected authorized stores inside the requested window are refreshed',async()=>{
  const data=[{revision:'12',changes:[{date:'2026-12-29',codes:['a','b','secret']},{date:'2026-11-29',codes:['c']}]},{revision:'13',changes:[{date:'2026-12-30',codes:['b'] }]}];
  assert.deepEqual(await getLaskaHistoryChanges(pool(data),11,13,'2026-12-01','2026-12-31',['a','b','c']),{complete:true,codes:['a','b']});
  assert.deepEqual(await getLaskaHistoryChanges(pool(data),11,13,'2026-11-30','2026-12-27',['a','b','c']),{complete:true,codes:[]});
});
test('missing revision and dictionary changes require conservative refresh',async()=>{
  assert.deepEqual(await getLaskaHistoryChanges(pool([{revision:13,changes:[]}]),11,13,'2026-12-01','2026-12-31',['a']),{complete:false});
  assert.deepEqual(await getLaskaHistoryChanges(pool([]),13,13,'2026-12-01','2026-12-31',['a']),{complete:true,codes:[]});
});
