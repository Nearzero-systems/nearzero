-- Removing Nearzero from the servers it manages when the Nearzero host is uninstalled (spec 32.10).
-- The uninstaller asks the control plane's command for the list, then starts one batch: a row per
-- server, which the control plane's job fills in as each server's runner answers `server.uninstall`,
-- and which the command reads to tell the person, server by server. Names and addresses are copied,
-- so a row still reads right if its server is deleted meanwhile.
CREATE TABLE server_uninstall (
  batch_id    uuid        NOT NULL,
  server_id   uuid        NOT NULL,
  server_name text        NOT NULL,
  address     text        NOT NULL,
  state       text        NOT NULL DEFAULT 'waiting'
    CHECK (state IN ('waiting', 'removing', 'removed', 'failed', 'offline')),
  message     text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (batch_id, server_id)
);

-- Server setup that found Nearzero 0.1.x on the server and was told to remove it first (spec 32.10).
ALTER TABLE server_setup_run
  ADD COLUMN remove_legacy boolean NOT NULL DEFAULT false;
