import { Router } from 'express';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { getPool } from '../db/index.js';
import { TENANT_IDS, isValidTenant } from '../config/tenants.js';
import { ROLES } from '../constants/roles.js';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { getUserProfile } from '../services/userProfileService.js';
import { configuredTenant, protectedClient, resolveClientAccess } from '../services/clientAccessProfile.js';

const router = Router();
const roles = [ROLES.AGENT, ROLES.SUPERVISOR, ROLES.MANAGER, ROLES.BRAND_MANAGER];
const field = z.string().trim().max(160);
const fields = {
  role: z.enum(roles),
  representative: field,
  department: field,
  departments: z.array(field.min(1)).max(30),
  brands: z.array(field.min(1)).max(60),
  enabled: z.boolean(),
};
const password = z.string().min(8).refine(s => Buffer.byteLength(s, 'utf8') <= 72 && s.trim().length >= 8);
const createSchema = z.object({
  ...fields,
  tenant: z.enum(TENANT_IDS),
  username: z.string().trim().toLowerCase().min(3).max(160).regex(/^[\p{L}\p{N}._+@-]+$/u),
  password,
});
const updateSchema = z.object({ ...fields, password: password.optional() });

const columns = 'id, email, role, access_profile, access_enabled, access_version, created_at';
const parseProfile = data => ({
  representative: data.representative,
  department: data.department,
  departments: data.departments,
  brands: data.brands,
});
function publicClient(row, tenant) {
  const access = resolveClientAccess(row, tenant);
  return {
    id: row.id,
    username: row.email,
    tenant,
    role: access?.role ?? row.role,
    representative: access?.profile.representative ?? '',
    department: access?.profile.department ?? '',
    departments: access?.profile.departments ?? [],
    brands: access?.profile.brands ?? [],
    enabled: row.access_enabled !== false && Boolean(access),
    configured: Boolean(access),
    protected: protectedClient(row, tenant),
    createdAt: row.created_at,
    accessVersion: row.access_version,
  };
}
const validateRoleProfile = data => Boolean(data.representative) &&
  (data.role !== ROLES.AGENT || Boolean(data.department)) &&
  (data.role !== ROLES.SUPERVISOR || data.departments.length > 0) &&
  (data.role !== ROLES.BRAND_MANAGER || data.brands.length > 0);
const invalidInput = res => res.status(400).json({ message: 'Заповніть коректно логін, пароль і профіль доступу. Пароль — від 8 символів (макс. 72 байти).' });
const duplicate = res => res.status(409).json({ message: 'Цей логін вже зареєстрований в SODA.' });

router.use(authenticate, authorize(ROLES.ADMIN));
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.get('/', async (req, res) => {
  const clients = (await Promise.all(TENANT_IDS.map(async tenant => {
    const result = await getPool(tenant).query(`SELECT ${columns} FROM public.users ORDER BY lower(email)`);
    return result.rows.map(row => publicClient(row, tenant));
  }))).flat();
  res.json({ clients });
});

router.post('/', async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success || !validateRoleProfile(parsed.data)) return invalidInput(res);
  const data = parsed.data;
  // Legacy names must remain attached to their original credential store.
  const reservedTenant = configuredTenant(getUserProfile(data.username));
  if (reservedTenant && reservedTenant !== data.tenant) return duplicate(res);

  const hash = await bcrypt.hash(data.password, 12);
  // One database-wide transaction lock serializes new logins even across both
  // companies. A duplicate username is rejected before an insert is attempted.
  const lock = await getPool('olgatorg').connect();
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT pg_advisory_xact_lock(193810489, 20261230)');
    for (const tenant of TENANT_IDS) {
      const db = tenant === 'olgatorg' ? lock : getPool(tenant);
      const found = await db.query('SELECT id FROM public.users WHERE lower(email) = $1', [data.username]);
      if (found.rows.length) {
        await lock.query('ROLLBACK');
        return duplicate(res);
      }
    }
    const db = data.tenant === 'olgatorg' ? lock : getPool(data.tenant);
    const result = await db.query(
      `INSERT INTO public.users(email,password_hash,role,access_profile,access_enabled,access_version)
       VALUES($1,$2,$3,$4::jsonb,$5,0) RETURNING ${columns}`,
      [data.username, hash, data.role, JSON.stringify(parseProfile(data)), data.enabled],
    );
    await lock.query('COMMIT');
    res.status(201).json({ client: publicClient(result.rows[0], data.tenant) });
  } catch (error) {
    await lock.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return duplicate(res);
    throw error;
  } finally {
    lock.release();
  }
});

router.put('/:tenant/:id', async (req, res) => {
  const { tenant, id } = req.params;
  if (!isValidTenant(tenant) || !/^\d+$/.test(id) || Number(id) > 2147483647) return invalidInput(res);
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success || !validateRoleProfile(parsed.data)) return invalidInput(res);
  const data = parsed.data;
  const db = await getPool(tenant).connect();
  try {
    await db.query('BEGIN');
    const current = (await db.query(`SELECT ${columns} FROM public.users WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!current) { await db.query('ROLLBACK'); return res.sendStatus(404); }
    if (protectedClient(current, tenant)) {
      await db.query('ROLLBACK');
      return res.status(403).json({ message: 'Обліковий запис адміністратора захищено від змін.' });
    }
    const hash = data.password ? await bcrypt.hash(data.password, 12) : null;
    const result = await db.query(
      `UPDATE public.users SET role = $1, access_profile = $2::jsonb,
       access_enabled = $3, password_hash = coalesce($4, password_hash),
       access_version = access_version + 1
       WHERE id = $5 RETURNING ${columns}`,
      [data.role, JSON.stringify(parseProfile(data)), data.enabled, hash, id],
    );
    await db.query('COMMIT');
    res.json({ client: publicClient(result.rows[0], tenant) });
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    db.release();
  }
});

// Never include credentials or SQL parameters in diagnostic errors.
router.use((error, req, res, next) => {
  void req; void next;
  console.error('Admin client access error:', error.code || error.name);
  res.status(503).json({ message: 'Не вдалося змінити доступ. Перевірте підключення й актуальність структури бази.' });
});
export default router;
