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
    query: { route: 'ПТТ-04', department: 'Обласний', store: '001', period: '4' },
    user: { role: 'supervisor', departments: ['Обласний'] },
  }, { json: data => data }, error => { throw error; });
  assert.deepEqual(calls[0].params, ['supervisor', '', ['Обласний'], 'Обласний', 'ПТТ-04', '', 4, '001']);
  assert.deepEqual(result, { rows: [{ code: '001' }] });
});

test('a shared route code requires a department before querying history', async () => {
  let calls = 0;
  const handler = createTerritorySalesHandler({ query: async () => {
    calls++;
    return { rows: [{ routes: [{ id: 'ПТТ-04', departments: ['Областний відділ', 'Філія'] }] }] };
  } }, routeDirectorySql);
  const res = { status: value => ({ json: data => ({ value, data }) }) };
  const reply = await handler({ query: { route: 'ПТТ-04' }, user: { role: 'admin' } },
    res, error => { throw error; });
  assert.equal(reply.value, 409);
  assert.equal(calls, 1);
});

test('a supervisor cannot select a department outside their access', async () => {
  const handler = createTerritorySalesHandler({ query: async () => assert.fail('unauthorized database query') }, routeDirectorySql);
  const res = { status: value => ({ json: () => value }) };
  assert.equal(await handler({ query: { route: 'ПТТ-04', department: 'Інший відділ' },
    user: { role: 'supervisor', departments: ['Областний відділ'] } },
  res, () => {}), 403);
});
