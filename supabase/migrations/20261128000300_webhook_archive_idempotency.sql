-- Preserve all historical rows, including duplicates. Only new archives carry
-- the stable Redis occurrence key used when archive succeeds but removal fails.
ALTER TABLE public.webhook_dlq_archive ADD COLUMN archive_key text UNIQUE;
