-- What each successful deploy of an application or a database applied (spec 32.27c): one SHA-256
-- fingerprint per group (runtime variables, build variables, source and build settings, ports,
-- mounts, a database's deploy settings), never the values. A service has changes waiting when
-- what is saved now gives other fingerprints than its running version's. Deployments from before
-- this have none, and fall back to when the variables were last saved.
ALTER TABLE deployment ADD COLUMN applied jsonb;
