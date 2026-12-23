-- 1004: model providers besides OpenRouter (spec 19.10). A workspace runs the Agent on one
-- provider at a time: OpenRouter ('model-key' stays its key), OpenAI, Anthropic, Google, xAI or
-- Mistral, and chooses the Agent's model from that provider's list.
ALTER TABLE workspace_secret DROP CONSTRAINT workspace_secret_kind_check;
ALTER TABLE workspace_secret ADD CONSTRAINT workspace_secret_kind_check CHECK (kind IN (
  'model-key', 'model-key-openai', 'model-key-anthropic', 'model-key-google', 'model-key-xai',
  'model-key-mistral', 'research-key', 'email-resend-key', 'email-smtp-password'
));

-- A model key's last check or use: the provider took it ('working'), refused the key itself
-- ('refused', so the Agent stops using it until it is saved again), or the account behind it is
-- out of credit ('limit'), with the provider's words; the models the provider offers for it that
-- the Agent can use ({id, name} entries); and when the Agent last used it. Saving a key again
-- clears them.
ALTER TABLE workspace_secret
  ADD COLUMN check_state   text CHECK (check_state IS NULL OR check_state IN ('working', 'refused', 'limit')),
  ADD COLUMN check_problem text CHECK (check_problem IS NULL OR length(check_problem) <= 300),
  ADD COLUMN checked_at    timestamptz,
  ADD COLUMN models        jsonb CHECK (models IS NULL OR jsonb_typeof(models) = 'array'),
  ADD COLUMN last_used_at  timestamptz;

-- The workspace's choice of the Agent's model, as its provider names it, and that provider (the
-- choice counts only while that provider's key is the workspace's); null is Automatic.
ALTER TABLE workspace_settings
  ADD COLUMN agent_model          text CHECK (agent_model IS NULL OR length(agent_model) BETWEEN 1 AND 200),
  ADD COLUMN agent_model_provider text CHECK (agent_model_provider IS NULL OR agent_model_provider IN (
    'openrouter', 'openai', 'anthropic', 'google', 'xai', 'mistral'
  )),
  ADD COLUMN agent_model_saved_by uuid REFERENCES person (id) ON DELETE SET NULL,
  ADD COLUMN agent_model_saved_at timestamptz,
  ADD CONSTRAINT workspace_settings_agent_model_pair
    CHECK ((agent_model IS NULL) = (agent_model_provider IS NULL));
