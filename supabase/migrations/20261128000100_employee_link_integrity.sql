-- F01: protect both ends of the employee/account ownership invariant.
-- Do not silently unlink existing evidence. Invalid installations must review
-- their links explicitly before this forward migration can be applied.
BEGIN;
LOCK TABLE public.users, public.employees IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.employees e JOIN public.users u ON u.id = e.user_id
    WHERE e.organization_id <> u.organization_id OR u.role <> 'EMPLOYEE'
  ) THEN
    RAISE EXCEPTION 'Invalid employee user links exist; review ownership and roles before applying this migration';
  END IF;
END $$;

CREATE FUNCTION public.enforce_employee_user_link()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE linked public.users;
BEGIN
  IF NEW.user_id IS NULL THEN RETURN NEW; END IF;
  -- Serialize linkage against account role/tenant changes, including callers
  -- using the service role. The lock is held until this transaction completes.
  SELECT * INTO linked FROM public.users WHERE id = NEW.user_id FOR SHARE;
  IF NOT FOUND OR linked.organization_id <> NEW.organization_id OR linked.role <> 'EMPLOYEE' THEN
    RAISE EXCEPTION 'Employee account must be an EMPLOYEE in the same organization'
      USING ERRCODE = '23514', CONSTRAINT = 'employee_user_ownership';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.enforce_linked_user_ownership()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.employees e WHERE e.user_id = OLD.id
      AND (e.organization_id <> NEW.organization_id OR NEW.role <> 'EMPLOYEE')
  ) THEN
    RAISE EXCEPTION 'Unlink employee before changing account organization or role'
      USING ERRCODE = '23514', CONSTRAINT = 'employee_user_ownership';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_employee_user_ownership
  BEFORE INSERT OR UPDATE OF user_id, organization_id ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.enforce_employee_user_link();
CREATE TRIGGER trg_linked_user_ownership
  BEFORE UPDATE OF organization_id, role ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.enforce_linked_user_ownership();

REVOKE ALL ON FUNCTION public.enforce_employee_user_link(), public.enforce_linked_user_ownership()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enforce_employee_user_link(), public.enforce_linked_user_ownership()
  TO service_role;

COMMIT;
