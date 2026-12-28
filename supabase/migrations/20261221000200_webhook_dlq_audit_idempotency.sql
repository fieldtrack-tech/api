-- Allow retrying an archived webhook DLQ job after Redis removal failure
-- without duplicating its corresponding audit evidence.
ALTER TABLE IF EXISTS public.admin_audit_log
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_audit_log_idempotency_key
  ON public.admin_audit_log (idempotency_key);

COMMENT ON COLUMN public.admin_audit_log.idempotency_key IS
  'Optional unique key for idempotent audit writes; NULL preserves append-only behavior.';
