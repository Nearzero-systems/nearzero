-- 0992: rollbacks (spec 33.2, 33.2a). "Redeploy this version" is a deployment of its own with the
-- trigger 'rollback', pointing at the earlier deployment it goes back to; when that one is deleted
-- the rollback stays, without the link. An image app's deployment also keeps the repository
-- digest it pulled (registry/name@sha256:…), so going back pulls that exact image, not whatever
-- the tag points to today. Deployments from before this have none.
ALTER TABLE deployment DROP CONSTRAINT IF EXISTS deployment_trigger_check;
ALTER TABLE deployment
  ADD CONSTRAINT deployment_trigger_check
  CHECK (trigger IN ('push', 'tag', 'webhook', 'manual', 'agent', 'redeploy', 'reload', 'rollback'));
ALTER TABLE deployment ADD COLUMN rollback_of uuid REFERENCES deployment(id) ON DELETE SET NULL;
ALTER TABLE deployment ADD COLUMN image_digest text;
