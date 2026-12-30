-- Run once in BOTH laska-db and olga-db before deploying backend/admin UI.
-- Additive only: preserve IDs, credentials and every existing role.
BEGIN;
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS access_profile jsonb,
  ADD COLUMN IF NOT EXISTS access_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS access_version integer NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS users_login_lower_unique ON public.users (lower(email));
COMMIT;
-- Existing known users retain their configured scope; unknown legacy rows
-- remain denied until an administrator saves a complete access profile.
