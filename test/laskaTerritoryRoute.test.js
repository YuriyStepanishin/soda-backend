import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTerritorySalesSql, createTerritorySalesHandler } from '../src/routes/laskaTerritorySales.js';

const routeDirectorySql = 'SELECT * FROM scoped_route_directory_test';

test('territory membership is a deduplicated exact-code match, not a sale or agent route', () => {
  const sql = buildTerritorySalesSql(routeDirectorySql);
  assert.match(sql, /metadata AS MATERIALIZED \([\s\S]*FROM points GROUP BY store_code/);
  assert.match(sql, /EXISTS \(SELECT 1 FROM metadata point WHERE point\.store_code = scoped\.store_code\)/);
  assert.match(sql, /FROM points WHERE route_code IS NOT NULL/);
  assert.doesNotMatch(sql, /s\.route_name|a\.route|route_code = \$5/);
  assert.match(sql, /sale_department = ANY\(\$3::text\[\]\)/);
});

test('outlet detail retains the same authorized route and text outlet code', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [{ rows: [{ code: '001' }] }] };
  } };
  const handler = createTerritorySalesHandler(pool, routeDirectorySql);
  const result = await handler({
    query: { route: 'ПТТ-04', store: '001', period: '4' },
    user: { role: 'supervisor', departments: ['Обласний'] },
  }, { json: data => data }, error => { throw error; });
  assert.deepEqual(calls[0].params, ['supervisor', '', ['Обласний'], '', 'ПТТ-04', '', 4, '001']);
  assert.deepEqual(result, { rows: [{ code: '001' }] });
});
