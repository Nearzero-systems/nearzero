-- 1010: when an administrator last went to the identity provider to test single sign-on and
-- hasn't come back (spec 49.4). A provider that refuses the request shows its own error and sends
-- nobody back, so this is all Nearzero can know about it. An answer clears it.
ALTER TABLE sso_connection ADD COLUMN test_started_at timestamptz;
