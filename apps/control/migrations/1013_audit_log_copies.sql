-- 1013: copies of the audit log in storage the workspace controls (spec 52). A copy goes to one
-- of the workspace's backup destinations or to an HTTPS address, and keeps its own place in the
-- log, so events are sent at least once and in order.
CREATE TABLE audit_copy (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid        NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  kind             text        NOT NULL CHECK (kind IN ('storage', 'webhook')),
  name             text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  -- Storage: the destination whose bucket and keys are used, and the folder inside it. A
  -- destination in use can't be deleted (the control plane says so first).
  destination_id   uuid        REFERENCES backup_destination (id),
  folder           text        CHECK (folder IS NULL OR length(folder) <= 200),
  -- Webhook: the address, the secret requests are signed with and one optional header, both
  -- sealed (spec 23.4).
  url              text        CHECK (url IS NULL OR length(url) <= 500),
  secret_sealed    text,
  header_sealed    text,
  -- Whether an administrator of this server set it up, who alone may send to private addresses,
  -- and for storage the endpoint the destination had then: once someone points the destination
  -- elsewhere, a private address is refused until the copy is saved again.
  internal_allowed boolean     NOT NULL DEFAULT false,
  endpoint_seen    text,
  -- Whether it carries the install's own events too (the first workspace's copies).
  install_events   boolean     NOT NULL DEFAULT false,
  -- The id of the last event the store or the receiver accepted.
  last_event_id    bigint      NOT NULL DEFAULT 0,
  events_sent      bigint      NOT NULL DEFAULT 0,
  last_sent_at     timestamptz,
  -- Failed tries in a row, what went wrong in plain words, and since when.
  failures         integer     NOT NULL DEFAULT 0,
  last_error       text,
  failing_since    timestamptz,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  -- Set while one process sends, so two never send the same events at once.
  sending_until    timestamptz,
  created_by       uuid        REFERENCES person (id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (kind = 'storage' AND destination_id IS NOT NULL AND folder IS NOT NULL
      AND url IS NULL AND secret_sealed IS NULL AND header_sealed IS NULL)
    OR (kind = 'webhook' AND url IS NOT NULL AND secret_sealed IS NOT NULL
      AND destination_id IS NULL AND folder IS NULL)
  )
);

CREATE UNIQUE INDEX audit_copy_name_idx ON audit_copy (workspace_id, lower(name));
CREATE INDEX audit_copy_due_idx ON audit_copy (next_attempt_at);
CREATE INDEX audit_copy_destination_idx ON audit_copy (destination_id)
  WHERE destination_id IS NOT NULL;
