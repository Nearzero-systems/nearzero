-- Countries for request traffic (spec 32.20). Each request's country is worked out from the
-- country table that ships inside Nearzero when the request is recorded, and saved here, so a
-- later table never changes it. The request log itself stays a file on the host; a request is
-- known by a hash of its log line (16 bytes of SHA-256), which doesn't change when cleanups
-- move the line within the file. Only the country is kept, never the address.
CREATE TABLE request_country (
  line_key  bytea       PRIMARY KEY CHECK (octet_length(line_key) = 16),
  -- When the request was made (the log line's time), for keeping only the newest.
  at        timestamptz NOT NULL,
  country   text        NOT NULL CHECK (country ~ '^([A-Z]{2}|private|unknown)$'),
  saved_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX request_country_at_idx ON request_country (at);

-- Requests made before this change keep no country (they show "—"). The recorder reads the
-- log from where it stopped: the file's identity and the offset after the last line it saw.
ALTER TABLE analytics_setting
  ADD COLUMN countries_since timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN country_file_id text,
  ADD COLUMN country_offset  bigint CHECK (country_offset >= 0);
