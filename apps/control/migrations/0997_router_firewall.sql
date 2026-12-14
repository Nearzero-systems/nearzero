-- 0997: The Firewall keeps its rules (spec 37.2). Each server's firewall ("host" or a server's
-- id): what it publishes and its draft, shared by everyone who may change it; who published it
-- and when; the version its runner last applied, or why it couldn't; and strict mode, which
-- lasts until a time. A server's row goes when the server is deleted.
CREATE TABLE router_firewall (
  target            text        PRIMARY KEY CHECK (length(target) BETWEEN 1 AND 64),
  published         jsonb       NOT NULL,
  published_version integer     NOT NULL DEFAULT 0 CHECK (published_version >= 0),
  published_at      timestamptz,
  published_by      uuid        REFERENCES person(id) ON DELETE SET NULL,
  draft             jsonb,
  draft_saved_at    timestamptz,
  draft_saved_by    uuid        REFERENCES person(id) ON DELETE SET NULL,
  -- Grows with every save, discard and publish, so two people can't overwrite each other.
  revision          integer     NOT NULL DEFAULT 0 CHECK (revision >= 0),
  strict_until      timestamptz,
  applied_version   integer     CHECK (applied_version >= 0),
  applied_at        timestamptz,
  apply_error       text
);
