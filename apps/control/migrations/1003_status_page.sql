-- 1003: the status page (spec 47). One page per workspace, the services on it with each one's
-- check state, and the downtime and gaps with no data the page draws, kept for 90 days.
CREATE TABLE status_page (
  workspace_id  uuid        PRIMARY KEY REFERENCES workspace (id) ON DELETE CASCADE,
  -- Its address name: /status/<slug> at Nearzero's address (47.2).
  slug          text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  title         text        NOT NULL CHECK (length(title) BETWEEN 1 AND 60),
  published     boolean     NOT NULL DEFAULT false,
  -- A domain of the workspace's own, like status.example.com.
  hostname      text        UNIQUE CHECK (hostname IS NULL OR length(hostname) BETWEEN 1 AND 253),
  updated_by    uuid        REFERENCES person (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- A service is on its own workspace's page at most once; deleting it takes it off (47.3).
CREATE TABLE status_page_service (
  service_id        uuid        PRIMARY KEY REFERENCES service (id) ON DELETE CASCADE,
  workspace_id      uuid        NOT NULL REFERENCES status_page (workspace_id) ON DELETE CASCADE,
  label             text        CHECK (label IS NULL OR length(label) BETWEEN 1 AND 60),
  position          integer     NOT NULL,
  added_at          timestamptz NOT NULL DEFAULT now(),
  -- The newest check (47.4): up, down or nodata, and why it was down.
  state             text        NOT NULL DEFAULT 'nodata' CHECK (state IN ('up', 'down', 'nodata')),
  cause             text,
  -- Down checks in a row, and the first one's time and cause: downtime starts on the second.
  down_streak       integer     NOT NULL DEFAULT 0,
  first_down_at     timestamptz,
  first_down_cause  text,
  open_downtime_id  uuid,
  first_checked_at  timestamptz,
  last_checked_at   timestamptz,
  -- Since when the checks have had no data, while they have none.
  gap_from          timestamptz
);
CREATE INDEX status_page_service_workspace ON status_page_service (workspace_id, position);

CREATE TABLE status_downtime (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id  uuid        NOT NULL REFERENCES status_page_service (service_id) ON DELETE CASCADE,
  started_at  timestamptz NOT NULL,
  ended_at    timestamptz,
  cause       text        NOT NULL
);
CREATE INDEX status_downtime_service ON status_downtime (service_id, started_at);

CREATE TABLE status_gap (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id  uuid        NOT NULL REFERENCES status_page_service (service_id) ON DELETE CASCADE,
  started_at  timestamptz NOT NULL,
  ended_at    timestamptz
);
CREATE INDEX status_gap_service ON status_gap (service_id, started_at);
