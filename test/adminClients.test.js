import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
process.env.JWT_SECRET = 'admin-clients-test-secret';
process.env.OLGATORG_NEON_URL = 'postgresql://localhost/olga';
process.env.LASKA_NEON_URL = 'postgresql://localhost/laska';
const { pools } = await import('../src/db/index.js');
const { default: adminClients } = await import('../src/routes/adminClientsRoutes.js');
const { default: authRoutes } = await import('../src/routes/authRoutes.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const legacyAdmin = 'y.stepanishin@gmail.com';
const legacyAgent = 'karvan.sm006@gmail.com';
const records = {
  olgatorg: [{ id: 1, email: legacyAdmin, role: 'admin', password_hash: 'legacy-hash', access_enabled: true, access_version: 0, access_profile: null }],
  laska: [{ id: 8, email: legacyAgent, role: 'agent', password_hash: 'legacy-hash', access_enabled: true, access_version: 0, access_profile: null },
    { id: 10, email: 'legacy-unknown', role: 'agent', password_hash: 'legacy-hash', access_enabled: true, access_version: 0, access_profile: null }],
};
const query = tenant => async (sql, params = []) => {
  const rows = records[tenant];
  if (/^(begin|commit|rollback)$/i.test(sql) || sql.includes('pg_advisory_xact_lock')) return { rows: [] };
  if (sql.startsWith('SELECT') && /lower\(email\) = \$1/.test(sql)) return { rows: rows.filter(r => r.email.toLowerCase() === params[0]) };
  if (sql.startsWith('SELECT') && sql.includes('WHERE id = $1')) return { rows: rows.filter(r => r.id === Number(params[0])) };
  if (sql.startsWith('SELECT') && sql.includes('ORDER BY lower(email)')) return { rows };
  if (sql.startsWith('INSERT')) {
    const [email, password_hash, role, profile, access_enabled] = params;
    const row = { id: 20, email, password_hash, role, access_profile: JSON.parse(profile), access_enabled, access_version: 0 };
    rows.push(row);
    return { rows: [row] };
  }
  if (sql.startsWith('UPDATE')) {
    const [role, profile, access_enabled, hash, id] = params;
    const row = rows.find(r => r.id === Number(id));
    Object.assign(row, { role, access_profile: JSON.parse(profile), access_enabled, access_version: row.access_version + 1, password_hash: hash ?? row.password_hash });
    return { rows: [row] };
  }
  assert.fail(`Unexpected test query: ${sql}`);
};
for (const tenant of Object.keys(records)) {
  pools[tenant].query = query(tenant);
  pools[tenant].connect = async () => ({ query: query(tenant), release() {} });
}
const app = express();
app.use(express.json());
app.use('/api/admin/clients', adminClients);
app.use('/api/auth', authRoutes);
app.use(errorHandler);
const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
test.after(() => server.close());
const base = `http://127.0.0.1:${server.address().port}`;
const signed = (id, email) => jwt.sign({ id, email }, process.env.JWT_SECRET, { expiresIn: '7d' });
const adminToken = signed(1, legacyAdmin);
const agentToken = signed(8, legacyAgent);
const call = (path, token, body, method = body ? 'POST' : 'GET') => fetch(base + path, {
  method, headers: {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body ? { 'Content-Type': 'application/json' } : {}),
  }, ...(body ? { body: JSON.stringify(body) } : {}),
});
const profile = { role: 'agent', representative: 'Тестовий представник', department: 'Областний відділ', departments: [], brands: [], enabled: true };

test('admin clients is server-authorized and does not return password hashes', async () => {
  assert.equal((await call('/api/admin/clients', null)).status, 401);
  assert.equal((await call('/api/admin/clients', agentToken)).status, 403);
  const res = await call('/api/admin/clients', adminToken);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const data = await res.json();
  assert.equal(data.clients.length, 3);
  assert.equal(data.clients.find(c => c.username === legacyAdmin).protected, true);
  assert.equal(data.clients.find(c => c.username === 'legacy-unknown').enabled, false);
  assert.ok(!JSON.stringify(data).includes('password'));
  assert.ok(!JSON.stringify(data).includes('legacy-hash'));
});

test('admin creates hashed tenant-scoped nick account; login, block, reset, reenable revoke prior sessions', async () => {
  const password = 'secure-test-only';
  const response = await call('/api/admin/clients', adminToken, { ...profile, tenant: 'laska', username: 'Test.Nick', password });
  assert.equal(response.status, 201);
  const created = (await response.json()).client;
  assert.equal(created.username, 'test.nick');
  assert.equal(created.enabled, true);
  assert.ok(await bcrypt.compare(password, records.laska.find(r => r.id === created.id).password_hash));
  assert.ok(!JSON.stringify(created).includes(password));
  assert.equal((await call('/api/admin/clients', adminToken, { ...profile, tenant: 'olgatorg', username: 'test.nick', password })).status, 409);
  const login = await call('/api/auth/login', null, { email: 'TEST.NICK', password });
  assert.equal(login.status, 200);
  const { token, user } = (await login.json()).data;
  assert.equal(user.role, 'agent');
  assert.equal(user.tenant, 'laska');
  assert.equal(user.representative, profile.representative);
  assert.equal((await call('/api/auth/session', token)).status, 200);
  assert.equal((await call('/api/admin/clients', token)).status, 403);
  const path = `/api/admin/clients/laska/${created.id}`;
  assert.equal((await call(path, adminToken, { ...profile, enabled: false }, 'PUT')).status, 200);
  assert.equal((await call('/api/auth/session', token)).status, 403);
  assert.equal((await call('/api/auth/login', null, { email: 'test.nick', password })).status, 401);
  assert.equal((await call(path, adminToken, { ...profile, password: 'new-password-test' }, 'PUT')).status, 200);
  assert.equal((await call('/api/auth/session', token)).status, 403);
  assert.equal((await call('/api/auth/login', null, { email: 'test.nick', password })).status, 401);
  assert.equal((await call('/api/auth/login', null, { email: 'test.nick', password: 'new-password-test' })).status, 200);
});

test('protected admin cannot be blocked or modified; new admins cannot be created', async () => {
  assert.equal((await call('/api/admin/clients/olgatorg/1', adminToken, { ...profile, enabled: false }, 'PUT')).status, 403);
  assert.equal((await call('/api/admin/clients', adminToken, { ...profile, role: 'admin', tenant: 'laska', username: 'extra-admin', password: 'secure-test-only' })).status, 400);
  assert.equal((await call('/api/auth/session', adminToken)).status, 200);
});

test('invalid role scopes and missing accounts are denied', async () => {
  assert.equal((await call('/api/admin/clients', adminToken, { ...profile, department: '', tenant: 'laska', username: 'bad-agent', password: 'secure-test-only' })).status, 400);
  assert.equal((await call('/api/auth/session', signed(10, 'legacy-unknown'))).status, 403);
  assert.equal((await call('/api/auth/session', signed(88, legacyAgent))).status, 403);
});
