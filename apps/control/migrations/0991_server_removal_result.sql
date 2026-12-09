-- What removing Nearzero from a deleted server did (spec 32.28e): how it went (removed, never
-- there, the Nearzero host too, unreachable, refused), whether its runner or the uninstaller
-- over SSH did it, what was removed and what stayed, with why and the commands that remove the
-- rest. Written once, before the server's records go, so a retried job doesn't do it twice.
ALTER TABLE server_removal ADD COLUMN uninstall jsonb;
