-- ============================================================
-- 055_broadcast_recipients_account_id.sql
--
-- Scoped fix for broadcast_recipients.account_id missing on
-- deployments where 051 was not applied. Idempotent (IF NOT EXISTS /
-- CREATE OR REPLACE) so it is safe both on fresh resets and on
-- databases that already ran 051.
-- ============================================================

-- 1. Ensure direct account_id column exists on broadcast_recipients
ALTER TABLE public.broadcast_recipients
  ADD COLUMN IF NOT EXISTS account_id UUID REFERENCES public.accounts(id) ON DELETE CASCADE;

-- 2. Backfill existing recipient rows from their parent broadcast
UPDATE public.broadcast_recipients br
SET account_id = b.account_id
FROM public.broadcasts b
WHERE br.broadcast_id = b.id
  AND br.account_id IS NULL;

-- 3. Composite / tenant indexes for isolated lookups
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_account
  ON public.broadcast_recipients(account_id);

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_account_wamid
  ON public.broadcast_recipients(account_id, whatsapp_message_id)
  WHERE whatsapp_message_id IS NOT NULL;

-- 4. Guarantee account_id matches the parent broadcast on INSERT
--    (auto-fills when omitted, rejects cross-tenant mismatches)
CREATE OR REPLACE FUNCTION public.set_broadcast_recipient_account_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_parent_account_id UUID;
BEGIN
  IF NEW.broadcast_id IS NOT NULL THEN
    SELECT account_id INTO v_parent_account_id
    FROM public.broadcasts
    WHERE id = NEW.broadcast_id;

    IF NEW.account_id IS NULL THEN
      NEW.account_id := v_parent_account_id;
    ELSIF v_parent_account_id IS NOT NULL AND NEW.account_id <> v_parent_account_id THEN
      RAISE EXCEPTION 'Mismatched account_id (%) for broadcast (%) belonging to account (%)',
        NEW.account_id, NEW.broadcast_id, v_parent_account_id
        USING ERRCODE = '23503';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_broadcast_recipient_account_id ON public.broadcast_recipients;
CREATE TRIGGER trg_set_broadcast_recipient_account_id
BEFORE INSERT ON public.broadcast_recipients
FOR EACH ROW
EXECUTE FUNCTION public.set_broadcast_recipient_account_id();

-- 5. Tenant-scoped RLS policies (supporting direct account_id and legacy NULL fallback)
DROP POLICY IF EXISTS broadcast_recipients_select ON public.broadcast_recipients;
CREATE POLICY broadcast_recipients_select ON public.broadcast_recipients FOR SELECT
  USING (
    (account_id IS NOT NULL AND is_account_member(account_id))
    OR (
      account_id IS NULL AND EXISTS (
        SELECT 1 FROM public.broadcasts b
        WHERE b.id = broadcast_recipients.broadcast_id AND is_account_member(b.account_id)
      )
    )
  );

DROP POLICY IF EXISTS broadcast_recipients_modify ON public.broadcast_recipients;
CREATE POLICY broadcast_recipients_modify ON public.broadcast_recipients FOR ALL
  USING (
    (account_id IS NOT NULL AND is_account_member(account_id, 'agent'))
    OR (
      account_id IS NULL AND EXISTS (
        SELECT 1 FROM public.broadcasts b
        WHERE b.id = broadcast_recipients.broadcast_id AND is_account_member(b.account_id, 'agent')
      )
    )
  )
  WITH CHECK (
    (account_id IS NOT NULL AND is_account_member(account_id, 'agent'))
    OR (
      account_id IS NULL AND EXISTS (
        SELECT 1 FROM public.broadcasts b
        WHERE b.id = broadcast_recipients.broadcast_id AND is_account_member(b.account_id, 'agent')
      )
    )
  );

-- 6. Reload PostgREST schema cache so API clients immediately see account_id
NOTIFY pgrst, 'reload schema';
