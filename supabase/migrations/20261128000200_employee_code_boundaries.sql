-- F14/F15: same identifier contract as standalone Android, forward-only.
CREATE OR REPLACE FUNCTION public.generate_employee_code(p_prefix text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE sequence_value text;
BEGIN
  sequence_value := nextval('public.employee_code_seq')::text;
  RETURN p_prefix || lpad(sequence_value, greatest(4, length(sequence_value)), '0');
END $$;

CREATE OR REPLACE FUNCTION public.fn_auto_create_employee()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE sequence_value text;
BEGIN
  IF NEW.role <> 'EMPLOYEE' THEN RETURN NEW; END IF;
  sequence_value := nextval('public.employee_code_seq')::text;
  INSERT INTO public.employees (
    id, organization_id, user_id, name, phone, employee_code,
    is_active, last_activity_at, created_at, updated_at
  ) VALUES (
    gen_random_uuid(), NEW.organization_id, NEW.id,
    initcap(replace(split_part(NEW.email, '@', 1), '.', ' ')), NULL,
    'EMP' || lpad(sequence_value, greatest(4, length(sequence_value)), '0'),
    true, NULL, now(), now()
  );
  RETURN NEW;
END $$;

-- int32 is an optional sorting hint, never a restriction on identifiers.
CREATE OR REPLACE FUNCTION public.employee_code_numeric(code text)
RETURNS integer LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE digits text := ltrim(substring(code FROM '[0-9]+'), '0');
BEGIN
  IF digits IS NULL THEN RETURN NULL; END IF;
  IF digits = '' THEN RETURN 0; END IF;
  IF length(digits) > 10 OR
    (length(digits) = 10 AND digits COLLATE "C" > '2147483647' COLLATE "C")
    THEN RETURN NULL;
  END IF;
  RETURN digits::integer;
END $$;

CREATE OR REPLACE FUNCTION public.set_employee_number()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.employee_number := public.employee_code_numeric(NEW.employee_code);
  RETURN NEW;
END $$;

UPDATE public.employees SET employee_number = public.employee_code_numeric(employee_code)
WHERE employee_number IS DISTINCT FROM public.employee_code_numeric(employee_code);

REVOKE ALL ON FUNCTION public.generate_employee_code(text), public.fn_auto_create_employee(),
  public.employee_code_numeric(text), public.set_employee_number() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.generate_employee_code(text), public.fn_auto_create_employee(),
  public.employee_code_numeric(text), public.set_employee_number() TO service_role;
