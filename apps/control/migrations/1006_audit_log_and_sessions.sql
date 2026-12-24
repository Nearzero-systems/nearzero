-- 1006: the audit log page (spec 49.7) and how long a session lasts without activity (49.2).
-- Both are the install's own settings, kept with what else belongs to the install.
ALTER TABLE install_state
  ADD COLUMN audit_retention_days integer NOT NULL DEFAULT 90
    CHECK (audit_retention_days IN (90, 180, 365, 730)),
  ADD COLUMN session_idle_hours integer NOT NULL DEFAULT 168
    CHECK (session_idle_hours IN (12, 24, 168, 720));

-- Sign-ins and account changes belong to no workspace; the log finds them by person.
CREATE INDEX audit_event_person_idx ON audit_event (actor_person_id, id)
  WHERE workspace_id IS NULL;
CREATE INDEX audit_event_workspace_id_idx ON audit_event (workspace_id, id);
