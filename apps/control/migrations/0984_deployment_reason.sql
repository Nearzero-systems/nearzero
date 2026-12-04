-- Why Nearzero started a deployment by itself (spec 32.15, 31b G2-06). The health watch's
-- replacement of an unhealthy container records which container failed and for how long, so
-- the deploy log and the service's Logs tab both say when and why it was replaced.
ALTER TABLE deployment ADD COLUMN reason text;
