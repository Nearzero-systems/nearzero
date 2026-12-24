-- 1011: roles a workspace makes for itself, beside Owner, Admin and Member (spec 51.9). Someone
-- with one is a member whose role says what they may do with what they are given: `permissions`
-- holds everyday rights every plain member has (services.deploy, agent.use …) and capabilities
-- (projects.create …), by key. A role in use can't be deleted, so nobody silently gains rights.
CREATE TABLE workspace_role (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid        NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  name         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  description  text        NOT NULL DEFAULT '' CHECK (length(description) <= 240),
  permissions  text[]      NOT NULL DEFAULT '{}',
  created_by   uuid        REFERENCES person (id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, workspace_id)
);

CREATE UNIQUE INDEX workspace_role_name_idx ON workspace_role (workspace_id, lower(name));

ALTER TABLE membership
  ADD COLUMN custom_role_id uuid,
  ADD CONSTRAINT membership_custom_role_fk
    FOREIGN KEY (custom_role_id, workspace_id) REFERENCES workspace_role (id, workspace_id),
  ADD CONSTRAINT membership_custom_role_check CHECK (custom_role_id IS NULL OR role = 'member');

ALTER TABLE invitation
  ADD COLUMN custom_role_id uuid,
  ADD CONSTRAINT invitation_custom_role_fk
    FOREIGN KEY (custom_role_id, workspace_id) REFERENCES workspace_role (id, workspace_id),
  ADD CONSTRAINT invitation_custom_role_check CHECK (custom_role_id IS NULL OR role = 'member');

-- The role people join with through single sign-on.
ALTER TABLE sso_connection
  ADD COLUMN new_custom_role_id uuid,
  ADD CONSTRAINT sso_connection_custom_role_fk
    FOREIGN KEY (new_custom_role_id, workspace_id) REFERENCES workspace_role (id, workspace_id),
  ADD CONSTRAINT sso_connection_custom_role_check
    CHECK (new_custom_role_id IS NULL OR new_role = 'member');

CREATE INDEX membership_custom_role_idx ON membership (custom_role_id)
  WHERE custom_role_id IS NOT NULL;
CREATE INDEX invitation_custom_role_idx ON invitation (custom_role_id)
  WHERE custom_role_id IS NOT NULL;
