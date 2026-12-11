-- 0993: Compose rollbacks (spec 33.2, 33.2a). A successful Compose deploy keeps the Compose file and
-- Nearzero's additions it ran with, and the repository digest of each pulled (not built) service's
-- image, as { composeFile, additionsFile, images: { <service>: <repo@sha256:…> } }; going back to
-- that version runs them again. They hold no secrets: values reach Compose only through the env
-- file. Deployments from before this have none, and can't be gone back to.
ALTER TABLE deployment ADD COLUMN compose_files jsonb;
