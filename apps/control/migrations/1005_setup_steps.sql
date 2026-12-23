-- 1005: setup has a sixteenth step, "Turn on automatic security updates" (spec 46.2), and the run
-- records the step it is on. The steps are counted in code (SETUP_STEPS), so the table only asks
-- for a step number, not for how many there are.
ALTER TABLE server_setup_run DROP CONSTRAINT IF EXISTS server_setup_run_step_check;
ALTER TABLE server_setup_run ADD CONSTRAINT server_setup_run_step_check CHECK (step >= 1);
