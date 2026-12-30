import { ROLES } from '../constants/roles.js';
import { isValidTenant } from '../config/tenants.js';
import { getUserProfile } from './userProfileService.js';

const validRoles = new Set(Object.values(ROLES));
export const configuredTenant = profile =>
  profile ? (profile.role === ROLES.ADMIN ? profile.tenantAdmin : profile.tenant) : null;

const list = values => Array.isArray(values) ? values.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()) : [];
const field = value => typeof value === 'string' && value.trim() ? value.trim() : null;

// An existing database credential alone never grants access unless there is a
// recognized legacy profile or an explicitly saved managed profile.
export function resolveClientAccess(row, tenant) {
  if (!row || !isValidTenant(tenant)) return null;
  const legacy = getUserProfile(row.email);
  if (row.access_profile != null) {
    const role = row.role;
    if (!validRoles.has(role) || role === ROLES.ADMIN) return null;
    const profile = {
      tenant, role,
      representative: field(row.access_profile.representative),
      department: field(row.access_profile.department),
      departments: list(row.access_profile.departments),
      brands: list(row.access_profile.brands),
    };
    if (role === ROLES.AGENT && (!profile.representative || !profile.department)) return null;
    if (role === ROLES.SUPERVISOR && !profile.departments.length) return null;
    if (role === ROLES.BRAND_MANAGER && !profile.brands.length) return null;
    return { role, profile, managed: true };
  }
  if (!legacy || configuredTenant(legacy) !== tenant || !validRoles.has(legacy.role)) return null;
  // Preserve the established database role, but never elevate to admin from a
  // non-admin hard-coded profile (nor downgrade the sole protected admin).
  const role = validRoles.has(row.role) ? row.role : legacy.role;
  if ((role === ROLES.ADMIN) !== (legacy.role === ROLES.ADMIN)) return null;
  return { role, profile: legacy, managed: false };
}

export const canAuthenticateClient = row => !!row && row.access_enabled !== false;
export const clientAccessVersion = row => Number.isInteger(row?.access_version) ? row.access_version : 0;
export const protectedClient = (row, tenant) => row?.role === ROLES.ADMIN
  || (configuredTenant(getUserProfile(row?.email)) === tenant && getUserProfile(row?.email)?.role === ROLES.ADMIN);
