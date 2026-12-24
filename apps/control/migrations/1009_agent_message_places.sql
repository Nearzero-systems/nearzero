-- 1009: projects and servers attached to a message to the Agent (spec 19.3, 51.6), as they were
-- named when it was sent: {kind: 'project' | 'server', id, name} entries, the Nearzero host's id
-- being 'host'.
ALTER TABLE agent_message
  ADD COLUMN places jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(places) = 'array');
