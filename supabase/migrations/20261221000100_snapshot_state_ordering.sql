-- Make employee_latest_sessions monotonic under concurrent and delayed writes.
-- The ON CONFLICT predicate is evaluated while PostgreSQL holds the conflicting
-- row lock, unlike a preceding SELECT/IF staleness check.
CREATE OR REPLACE FUNCTION public.fn_update_employee_latest_session()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.employee_latest_sessions AS existing_row (
    employee_id, organization_id, session_id,
    latest_checkin, latest_checkout,
    total_distance_km, total_duration_seconds,
    status, updated_at
  )
  VALUES (
    NEW.employee_id,
    NEW.organization_id,
    NEW.id,
    NEW.checkin_at,
    NEW.checkout_at,
    NEW.total_distance_km,
    NEW.total_duration_seconds,
    CASE
      WHEN NEW.checkout_at IS NULL THEN 'ACTIVE'
      WHEN NEW.checkout_at > now() - interval '24 hours' THEN 'RECENT'
      ELSE 'INACTIVE'
    END,
    now()
  )
  ON CONFLICT (employee_id) DO UPDATE SET
    session_id = EXCLUDED.session_id,
    organization_id = EXCLUDED.organization_id,
    latest_checkin = EXCLUDED.latest_checkin,
    latest_checkout = EXCLUDED.latest_checkout,
    total_distance_km = EXCLUDED.total_distance_km,
    total_duration_seconds = EXCLUDED.total_duration_seconds,
    status = EXCLUDED.status,
    updated_at = now()
  WHERE existing_row.latest_checkin IS NULL
     OR existing_row.session_id IS NULL
     OR (existing_row.latest_checkin, existing_row.session_id)
        <= (EXCLUDED.latest_checkin, EXCLUDED.session_id);

  RETURN NEW;
END;
$$;

-- Refresh the pending-expense projection from its source row while holding the
-- source row lock. Delayed/retried queue events therefore never replay captured
-- status/amount data over a newer approval or rejection.
CREATE OR REPLACE FUNCTION public.refresh_pending_expense_snapshot(p_expense_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  source_expense record;
BEGIN
  SELECT id, organization_id, employee_id, amount, submitted_at, status
    INTO source_expense
    FROM public.expenses
   WHERE id = p_expense_id
   FOR UPDATE;

  IF NOT FOUND OR source_expense.status <> 'PENDING' THEN
    DELETE FROM public.pending_expenses WHERE id = p_expense_id;
    RETURN;
  END IF;

  INSERT INTO public.pending_expenses (
    id, organization_id, employee_id, amount, submitted_at
  ) VALUES (
    source_expense.id,
    source_expense.organization_id,
    source_expense.employee_id,
    source_expense.amount,
    source_expense.submitted_at
  )
  ON CONFLICT (id) DO UPDATE SET
    organization_id = EXCLUDED.organization_id,
    employee_id = EXCLUDED.employee_id,
    amount = EXCLUDED.amount,
    submitted_at = EXCLUDED.submitted_at;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_pending_expense_snapshot(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_pending_expense_snapshot(uuid)
  TO service_role;
