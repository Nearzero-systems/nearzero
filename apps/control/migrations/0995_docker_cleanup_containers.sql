-- 0995: "Clean up now" removes the stopped containers Nearzero doesn't manage that the person
-- confirmed (spec 36). The last run says how many went (null when none were asked for), and
-- why any asked for stayed.
ALTER TABLE docker_cleanup ADD COLUMN last_removed_containers integer;
ALTER TABLE docker_cleanup ADD COLUMN last_containers_note text;
