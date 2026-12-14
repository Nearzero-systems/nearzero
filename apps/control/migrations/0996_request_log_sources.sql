-- 0996: Request logs on every server (spec 37.1). Each place Nearzero reads a request log from
-- (the Nearzero host, or a server, by its id) keeps whether its router took the recording
-- setting, where the country recorder stopped in its log (as 0981 kept for the host alone), and
-- why its last cleanup didn't run. A server's row goes when the server is deleted.
CREATE TABLE request_log_source (
  target          text        PRIMARY KEY CHECK (length(target) BETWEEN 1 AND 64),
  applied_at      timestamptz,
  apply_error     text,
  country_file_id text,
  country_offset  bigint      CHECK (country_offset >= 0),
  cleanup_error   text
);

-- The host keeps what it had.
INSERT INTO request_log_source (target, applied_at, apply_error, country_file_id, country_offset)
SELECT 'host', applied_at, apply_error, country_file_id, country_offset FROM analytics_setting;
