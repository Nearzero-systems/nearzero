-- 1002: automatic security updates (spec 46), one row per server or the Nearzero host ("host"),
-- like docker_cleanup. Removing a server removes its row (server-setup/removal.ts).
CREATE TABLE security_updates (
  target            text        PRIMARY KEY CHECK (length(target) BETWEEN 1 AND 64),
  -- The person's choice; null until one is made, which counts as on (46.2).
  automatic         boolean,
  -- The newest good check (46.4): what the server said, and when.
  check_result      jsonb,
  checked_at        timestamptz,
  -- The last check that failed after it, in plain words.
  check_error       text,
  check_error_at    timestamptz,
  -- Since when security updates have been waiting, so a card shows them after 2 days (46.3).
  waiting_since     timestamptz,
  -- The last Update now (46.5).
  run_at            timestamptz,
  run_finished_at   timestamptz,
  run_installed     integer,
  run_error         text,
  run_output        text,
  -- "Server needs a restart" went out for the restart the checks still find (46.4).
  restart_notified  boolean     NOT NULL DEFAULT false
);
