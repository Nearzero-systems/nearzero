-- Servers' runners update themselves after an upgrade (spec 32.25). One row per update of one
-- server's runner, from the version it reported to the one this Nearzero carries: waiting its
-- turn (work runs on the server, or another server of the workspace is being updated), running
-- over SSH, then succeeded or failed with the reason people read. The newest row is what the
-- server's card and Overview show; older ones are pruned, and the audit trail keeps the record.
CREATE TABLE runner_update (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  server_id    uuid        NOT NULL REFERENCES server (id) ON DELETE CASCADE,
  workspace_id uuid        NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  from_version text        NOT NULL,
  to_version   text        NOT NULL,
  state        text        NOT NULL DEFAULT 'waiting'
                           CHECK (state IN ('waiting', 'running', 'succeeded', 'failed')),
  -- A runner connected, the daily retry, or "Update runner".
  trigger      text        NOT NULL CHECK (trigger IN ('connected', 'daily', 'manual')),
  -- What a waiting update waits for: work on the server, another server's update, or setup.
  waiting_for  text        CHECK (waiting_for IN ('work', 'workspace', 'setup')),
  -- Why it failed, in setup's words where it is one of setup's failures (never secrets).
  failure_kind text,
  reason       text,
  -- What the update did on the server, for whoever looks into a failure.
  log          text        NOT NULL DEFAULT '',
  job_id       bigint,
  requested_by uuid        REFERENCES person (id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  -- When the new runner was started, so only a connection after it counts.
  switched_at  timestamptz,
  finished_at  timestamptz,
  -- Moves at least every 30 seconds while it runs.
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX runner_update_server_idx ON runner_update (server_id, created_at DESC);
-- At most one open update per server.
CREATE UNIQUE INDEX runner_update_one_open_idx ON runner_update (server_id)
  WHERE state IN ('waiting', 'running');
-- One server at a time per workspace.
CREATE UNIQUE INDEX runner_update_one_running_idx ON runner_update (workspace_id)
  WHERE state = 'running';
