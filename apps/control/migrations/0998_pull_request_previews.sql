-- 0998: pull request previews (spec 33.1, 42). A preview runs as a service of its own, linked to
-- its app by preview_of, so it has its own deployments, containers, volumes, routes and address,
-- and removing it is a service's teardown. It belongs to the app's environment for its variables
-- but is listed nowhere services are; its name is unique per app and pull request instead of per
-- environment. pull_request_preview keeps each pull request an app hears of, open or closed, with
-- its state, the comment Nearzero keeps on it, and the preview service while one exists.
ALTER TABLE service ADD COLUMN preview_of uuid REFERENCES service(id) ON DELETE CASCADE;
ALTER TABLE service ADD COLUMN preview_number integer CHECK (preview_number > 0);
ALTER TABLE service ADD CONSTRAINT service_preview_check
  CHECK ((preview_of IS NULL) = (preview_number IS NULL));
DROP INDEX service_name_idx;
CREATE UNIQUE INDEX service_name_idx ON service (environment_id, lower(name)) WHERE preview_of IS NULL;
CREATE UNIQUE INDEX service_preview_idx ON service (preview_of, preview_number) WHERE preview_of IS NOT NULL;

CREATE TABLE pull_request_preview (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  app_id         uuid        NOT NULL REFERENCES service(id) ON DELETE CASCADE,
  number         integer     NOT NULL CHECK (number > 0),
  title          text        NOT NULL DEFAULT '' CHECK (length(title) <= 300),
  head_branch    text        NOT NULL CHECK (length(head_branch) BETWEEN 1 AND 255),
  base_branch    text        NOT NULL CHECK (length(base_branch) BETWEEN 1 AND 255),
  head_commit    text        NOT NULL CHECK (head_commit ~ '^[0-9a-f]{7,64}$'),
  head_ref       text        CHECK (length(head_ref) <= 255),
  author         text        NOT NULL DEFAULT '' CHECK (length(author) <= 100),
  url            text        CHECK (length(url) <= 1000),
  -- The repository the pull request is on, so a preview goes when the app builds another one.
  repository     text        CHECK (length(repository) <= 255),
  from_fork      boolean     NOT NULL DEFAULT false,
  -- waiting: no free slot yet; building/ready/failed: its preview's last deploy; not_built:
  -- refused (a fork); removed: closed, or its preview taken down (service_id is cleared at once
  -- and a previews.remove job takes the service off its server).
  state          text        NOT NULL CHECK (state IN ('waiting', 'building', 'ready', 'failed', 'not_built', 'removed')),
  note           text        CHECK (length(note) <= 500),
  service_id     uuid        UNIQUE REFERENCES service(id) ON DELETE SET NULL,
  comment_id     text        CHECK (length(comment_id) <= 100),
  opened_at      timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  closed_at      timestamptz,
  UNIQUE (app_id, number)
);
CREATE INDEX pull_request_preview_open_idx ON pull_request_preview (app_id, opened_at)
  WHERE closed_at IS NULL;

ALTER TABLE deployment DROP CONSTRAINT IF EXISTS deployment_trigger_check;
ALTER TABLE deployment
  ADD CONSTRAINT deployment_trigger_check
  CHECK (trigger IN ('push', 'tag', 'webhook', 'manual', 'agent', 'redeploy', 'reload', 'rollback', 'preview'));

-- Webhooks Nearzero registers on GitLab, Gitea and Bitbucket now also send pull request events
-- (spec 33.1). Older ones send pushes only and are registered again when previews are turned on.
ALTER TABLE git_service_hook ADD COLUMN pull_requests boolean NOT NULL DEFAULT false;

-- A preview's deployment keeps its app and pull request, like the service name it keeps, so the
-- Deployments page shows "Preview #42" and links to the preview after the preview is gone.
ALTER TABLE deployment ADD COLUMN preview_of uuid;
ALTER TABLE deployment ADD COLUMN preview_number integer;
