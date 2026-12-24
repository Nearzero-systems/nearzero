-- 1008: the guided setup (spec 49.9). The owner's steps are now workspace, email, invite (their
-- team), agent, protect, address and ready. "name" stays an invited member's one step.

ALTER TABLE person DROP CONSTRAINT IF EXISTS person_onboarding_step_check;
ALTER TABLE person ADD CONSTRAINT person_onboarding_step_check CHECK (
  onboarding_step IN (
    'workspace', 'email', 'invite', 'agent', 'protect', 'address', 'ready', 'name'
  )
);
