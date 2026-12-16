-- 0999: what a pull request preview keeps from its events (spec 33.1). repository_id is the
-- host's id for the repository, which stays when the repository is renamed, so a rename never
-- reads as another repository. event_at is when the host last changed the pull request, by the
-- event that was applied: a late or repeated delivery older than that changes nothing.
ALTER TABLE pull_request_preview
  ADD COLUMN repository_id text CHECK (length(repository_id) <= 100),
  ADD COLUMN event_at timestamptz;
