-- Spec 32.23a: whose sight a notification channel and a volume backup schedule go by.
--
-- A channel sends only what its person may see: whoever last set where it sends (its URL,
-- address, chat or key). Existing channels count as set by whoever created them; a channel with
-- no known person (null) sends for the workspace's owners.
ALTER TABLE notification_channel
  ADD COLUMN sends_for uuid REFERENCES person (id) ON DELETE SET NULL;

UPDATE notification_channel SET sends_for = created_by;

-- A backup schedule runs for a person: whoever last edited it, else whoever added it. Their
-- rights decide whether a volume other apps share may be backed up. A schedule with no known
-- person (null) runs with the workspace owners' rights.
ALTER TABLE backup_schedule
  ADD COLUMN runs_for uuid REFERENCES person (id) ON DELETE SET NULL;

UPDATE backup_schedule SET runs_for = created_by;
