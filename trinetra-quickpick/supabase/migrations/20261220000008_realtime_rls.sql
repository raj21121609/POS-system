-- Narrowly scoped SELECT policy on realtime.messages for private channel authorization.
-- Does not alter RLS enablement (managed by Supabase) and grants no INSERT/UPDATE/DELETE access.
-- Allows an authenticated Realtime client to read only the topic matching its JWT `channel` claim.

DO $$
BEGIN
  IF to_regclass('realtime.messages') IS NOT NULL THEN
    DROP POLICY IF EXISTS quickpick_realtime_read_channel ON realtime.messages;
    CREATE POLICY quickpick_realtime_read_channel
      ON realtime.messages
      FOR SELECT
      TO authenticated
      USING (
        COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'channel', '') <> ''
        AND (current_setting('request.jwt.claims', true)::jsonb ->> 'channel') = realtime.topic()
      );
  END IF;
END $$;
