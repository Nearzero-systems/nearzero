-- Every kind of thing can be given one by one (spec 32.13): beside projects, servers and Git
-- accounts, a policy or a member's direct access now names backup destinations, notification
-- channels, DNS zones and SSH keys, each with "All …, including new ones".
ALTER TABLE access_policy
  ADD COLUMN all_backup_destinations   boolean NOT NULL DEFAULT false,
  ADD COLUMN all_notification_channels boolean NOT NULL DEFAULT false,
  ADD COLUMN all_dns_zones             boolean NOT NULL DEFAULT false,
  ADD COLUMN all_ssh_keys              boolean NOT NULL DEFAULT false;

ALTER TABLE member_access
  ADD COLUMN all_backup_destinations   boolean NOT NULL DEFAULT false,
  ADD COLUMN all_notification_channels boolean NOT NULL DEFAULT false,
  ADD COLUMN all_dns_zones             boolean NOT NULL DEFAULT false,
  ADD COLUMN all_ssh_keys              boolean NOT NULL DEFAULT false;

ALTER TABLE access_scope_item DROP CONSTRAINT access_scope_item_object_kind_check;
ALTER TABLE access_scope_item ADD CONSTRAINT access_scope_item_object_kind_check
  CHECK (object_kind IN (
    'project', 'environment', 'service', 'server', 'git_account',
    'backup_destination', 'notification_channel', 'dns_zone', 'ssh_key'
  ));

-- Until now a capability alone showed every one of its kind. Grants saved before this keep
-- what they showed: a policy or a member holding the capability that opened a kind gets "All"
-- of that kind, which the access dialog shows ticked. New members and policies start with none.
UPDATE access_policy SET
  all_backup_destinations = capabilities && ARRAY['backups.use-destinations', 'backups.manage-destinations'],
  all_notification_channels = capabilities && ARRAY['notifications.manage'],
  all_dns_zones = capabilities && ARRAY['dns.manage'],
  all_ssh_keys = capabilities && ARRAY['ssh-keys.use', 'ssh-keys.manage', 'servers.manage'];

UPDATE member_access SET
  all_backup_destinations = capabilities && ARRAY['backups.use-destinations', 'backups.manage-destinations'],
  all_notification_channels = capabilities && ARRAY['notifications.manage'],
  all_dns_zones = capabilities && ARRAY['dns.manage'],
  all_ssh_keys = capabilities && ARRAY['ssh-keys.use', 'ssh-keys.manage', 'servers.manage'];
