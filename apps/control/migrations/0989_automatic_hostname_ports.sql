-- Hostnames follow the service port unless someone chose a port for that hostname (spec 32.27b).
-- Create URL in the service header saved the service port of that moment (3000 by default) on
-- the automatic hostname it made, so the hostname kept sending traffic there whatever port the
-- app later used. Such a port equals the application's saved service port (3000 when none is
-- saved, as the deploy reads it): it was saved implicitly, so it is cleared, which changes no
-- route today. Any other saved port was chosen and is left alone.
UPDATE hostname AS h
SET port = NULL,
    updated_at = now()
FROM service AS s
WHERE h.service_id = s.id
  AND s.kind = 'application'
  AND h.automatic
  AND h.port IS NOT NULL
  AND h.port = CASE
    WHEN jsonb_typeof(s.settings -> 'servicePort') = 'number'
      AND (s.settings ->> 'servicePort')::numeric BETWEEN 1 AND 65535
      THEN (s.settings ->> 'servicePort')::numeric
    ELSE 3000
  END;
