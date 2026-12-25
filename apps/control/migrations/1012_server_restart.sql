-- 1012: restarting a server from Nearzero (spec 46.7). One row per restart of one server or the
-- Nearzero host ("host"), with what ran before it, so Nearzero can tell afterwards what is still
-- down. The newest row is what the server's card and Security tab show; older ones are pruned,
-- and the audit trail keeps the record. Removing a server removes its rows (removal.ts).
CREATE TABLE server_restart (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  target        text        NOT NULL CHECK (length(target) BETWEEN 1 AND 64),
  -- Null for the host, which belongs to no workspace.
  workspace_id  uuid        REFERENCES workspace (id) ON DELETE CASCADE,
  state         text        NOT NULL DEFAULT 'running'
                            CHECK (state IN ('running', 'succeeded', 'failed')),
  -- Where a running one is: asking the server, waiting for it to come back, checking its services.
  step          text        NOT NULL DEFAULT 'stopping'
                            CHECK (step IN ('stopping', 'waiting', 'checking')),
  -- The boot it ran before (the kernel's boot id and process 1's start), and that runner process.
  boot_before   text,
  runner_before bigint,
  -- The services' containers that ran before, and those still down at the end.
  containers    jsonb       NOT NULL DEFAULT '[]',
  down          jsonb       NOT NULL DEFAULT '[]',
  -- How often Nearzero started each container that stayed down.
  starts        jsonb       NOT NULL DEFAULT '{}',
  failure_kind  text,
  reason        text,
  requested_by  uuid        REFERENCES person (id) ON DELETE SET NULL,
  job_id        bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- When the server was asked to restart, came back, and had everything running.
  sent_at       timestamptz,
  back_at       timestamptz,
  good_since    timestamptz,
  finished_at   timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX server_restart_target_idx ON server_restart (target, created_at DESC);
-- At most one restart going per server.
CREATE UNIQUE INDEX server_restart_one_open_idx ON server_restart (target) WHERE state = 'running';
