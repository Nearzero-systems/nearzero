-- 0994: push deploys pause after a rollback (spec 33.2, 33.2a), so the next push doesn't undo it.
-- The rollback deployment that paused them; null means pushes deploy as usual. A manual deploy,
-- Resume and a later rollback clear or replace it.
ALTER TABLE service ADD COLUMN push_paused_by uuid REFERENCES deployment(id) ON DELETE SET NULL;
