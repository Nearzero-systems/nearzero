-- 1001: the console's own hostname once the host's router has held a certificate for it (spec
-- 45.4). From then on links, servers and Git providers may use it, so it changes only through the
-- install guide's migration steps, even if the certificate store later reads empty or it expires.
ALTER TABLE address_setting DROP CONSTRAINT IF EXISTS address_setting_key_check;
ALTER TABLE address_setting ADD CONSTRAINT address_setting_key_check
  CHECK (key IN ('public_ipv4', 'console_hostname', 'console_acme_email', 'console_hostname_secured'));
