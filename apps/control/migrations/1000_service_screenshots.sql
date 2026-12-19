-- 1000: screenshots of deployed sites (spec 43). Only the newest of each service is kept, so the
-- service is the key, and it goes with its service. deployment_id is the deploy it shows, null
-- once retention removed that deployment. The control plane reads the image's type and size from
-- its own header before storing it; the size limit is the runner's.
CREATE TABLE service_screenshot (
  service_id     uuid        PRIMARY KEY REFERENCES service(id) ON DELETE CASCADE,
  deployment_id  uuid        REFERENCES deployment(id) ON DELETE SET NULL,
  content_type   text        NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  bytes          bytea       NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 2097152),
  width          integer     NOT NULL CHECK (width BETWEEN 1 AND 16384),
  height         integer     NOT NULL CHECK (height BETWEEN 1 AND 16384),
  taken_at       timestamptz NOT NULL DEFAULT now()
);
