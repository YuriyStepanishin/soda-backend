import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import createError from 'http-errors';
import { findUserByEmail, findUserById, updateUserPasswordById } from '../models/userModel.js';
import { getUserProfile } from './userProfileService.js';
import { ROLES } from '../constants/roles.js';
import { TENANT_IDS, isValidTenant } from '../config/tenants.js';
import { canAuthenticateClient, clientAccessVersion, configuredTenant, resolveClientAccess } from './clientAccessProfile.js';

const buildUserContext = ({ user, profile, role, managed }) => ({
  id: user.id,
  email: user.email,
  role,
  ...(role === ROLES.ADMIN ? { tenantAdmin: profile.tenantAdmin } : { tenant: profile.tenant }),
  department: profile.department ?? null,
  departments: profile.departments || [],
  representative: profile.representative ?? null,
  brands: profile.brands || [],
  ...(managed ? { managedAccess: true } : {}),
});

const getAuthenticatedUser = async (email, tenantHint) => {
  const normalizedEmail = email.trim().toLowerCase();
  const legacyTenant = configuredTenant(getUserProfile(normalizedEmail));
  if (tenantHint !== undefined && (!isValidTenant(tenantHint) || (legacyTenant && tenantHint !== legacyTenant))) return null;

  const tenants = tenantHint ? [tenantHint] : legacyTenant ? [legacyTenant] : TENANT_IDS;
  const matched = (await Promise.all(tenants.map(async authTenant => ({
    authTenant, user: await findUserByEmail(authTenant, normalizedEmail),
  })))).filter(entry => entry.user);
  // Login identities must be globally unique. Never pick an ambiguous account.
  if (matched.length !== 1) return null;
  const { user, authTenant } = matched[0];
  if (!canAuthenticateClient(user)) return null;
  const access = resolveClientAccess(user, authTenant);
  return access ? { ...access, user, authTenant } : null;
};

export const loginUser = async ({ email, password }) => {
  const authenticated = await getAuthenticatedUser(email);
  if (!authenticated) throw createError(401, 'Невірний логін або пароль.');
  const { user, authTenant } = authenticated;
  const isMatch = await bcrypt.compare(password, user.password_hash);
  if (!isMatch) throw createError(401, 'Невірний логін або пароль.');

  const token = jwt.sign({
    id: user.id, email: user.email,
    authTenant, accessVersion: clientAccessVersion(user),
  }, process.env.JWT_SECRET, { expiresIn: '7d' });

  return { token, user: buildUserContext(authenticated) };
};

export const getAuthContextByEmail = async (email, session) => {
  const authenticated = await getAuthenticatedUser(email, session?.authTenant);
  if (!authenticated) return null;
  if (session && (
    authenticated.user.id !== session.id ||
    clientAccessVersion(authenticated.user) !== (session.accessVersion ?? 0)
  )) return null;
  return buildUserContext(authenticated);
};

export const changeUserPassword = async ({ user, currentPassword, newPassword }) => {
  const tenant = user.role === ROLES.ADMIN ? user.tenantAdmin : user.tenant;
  if (!tenant) throw new Error('Authentication tenant is not configured');
  const dbUser = await findUserById(tenant, user.id);
  if (!dbUser || !canAuthenticateClient(dbUser)) throw new Error('User not found');
  if (!(await bcrypt.compare(currentPassword, dbUser.password_hash))) {
    throw createError(400, 'Current password is invalid');
  }
  if (Buffer.byteLength(newPassword, 'utf8') > 72) throw createError(400, 'Пароль не може перевищувати 72 байти.');
  const passwordHash = await bcrypt.hash(newPassword, 10);
  await updateUserPasswordById({ tenant, id: dbUser.id, passwordHash });
  return { updated: true };
};
