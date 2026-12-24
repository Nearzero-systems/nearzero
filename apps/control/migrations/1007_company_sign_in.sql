-- 1007: company sign-in (spec 49): what a workspace asks of its people, how each session signed
-- in, single sign-on with OpenID Connect or SAML, and SCIM provisioning.

ALTER TABLE workspace
  ADD COLUMN require_two_factor boolean NOT NULL DEFAULT false,
  ADD COLUMN require_sso        boolean NOT NULL DEFAULT false;

-- One connection to an identity provider per workspace.
CREATE TABLE sso_connection (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         uuid        NOT NULL UNIQUE REFERENCES workspace (id) ON DELETE CASCADE,
  kind                 text        NOT NULL CHECK (kind IN ('oidc', 'saml')),
  -- The word on the sign-in button: "Continue with Okta".
  name                 text        NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  enabled              boolean     NOT NULL DEFAULT false,
  oidc_issuer          text,
  oidc_client_id       text,
  -- Sealed with the install key.
  oidc_secret_sealed   text,
  saml_entity_id       text,
  saml_sign_in_url     text,
  -- The provider's signing certificates, base64 DER without the PEM lines.
  saml_certificates    text[],
  -- Whether someone new at one of the domains gets an account the first time they sign in.
  add_people           boolean     NOT NULL DEFAULT true,
  new_role             text        NOT NULL DEFAULT 'member' CHECK (new_role IN ('admin', 'member')),
  -- What the last "Test sign-in" said, and why the last person was turned away.
  last_test            jsonb,
  last_problem         text,
  last_problem_at      timestamptz,
  created_by           uuid        REFERENCES person (id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, workspace_id),
  CHECK (kind <> 'oidc' OR (oidc_issuer IS NOT NULL AND oidc_client_id IS NOT NULL AND oidc_secret_sealed IS NOT NULL)),
  CHECK (kind <> 'saml' OR (saml_entity_id IS NOT NULL AND saml_sign_in_url IS NOT NULL AND cardinality(saml_certificates) > 0))
);

-- An email domain belongs to one connection on the install.
CREATE TABLE sso_domain (
  domain        text PRIMARY KEY CHECK (domain = lower(btrim(domain)) AND length(domain) BETWEEN 3 AND 253),
  connection_id uuid NOT NULL REFERENCES sso_connection (id) ON DELETE CASCADE
);

CREATE INDEX sso_domain_connection_idx ON sso_domain (connection_id);

-- The access policies new members start with.
CREATE TABLE sso_connection_policy (
  connection_id uuid NOT NULL,
  workspace_id  uuid NOT NULL,
  policy_id     uuid NOT NULL,
  PRIMARY KEY (connection_id, policy_id),
  FOREIGN KEY (connection_id, workspace_id) REFERENCES sso_connection (id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (policy_id, workspace_id) REFERENCES access_policy (id, workspace_id) ON DELETE CASCADE
);

-- Which account a provider's subject is. The subject decides, never the address.
CREATE TABLE sso_identity (
  connection_id uuid        NOT NULL REFERENCES sso_connection (id) ON DELETE CASCADE,
  subject       text        NOT NULL CHECK (length(subject) BETWEEN 1 AND 1024),
  person_id     uuid        NOT NULL REFERENCES person (id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, subject),
  UNIQUE (connection_id, person_id)
);

CREATE INDEX sso_identity_person_idx ON sso_identity (person_id);

-- A sign-in under way: 10 minutes, one answer, one browser.
CREATE TABLE sso_flow (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id   uuid        NOT NULL REFERENCES sso_connection (id) ON DELETE CASCADE,
  purpose         text        NOT NULL CHECK (purpose IN ('sign-in', 'test')),
  -- The administrator testing the connection.
  person_id       uuid        REFERENCES person (id) ON DELETE CASCADE,
  -- Hashes of the state sent to the provider and of the cookie in the browser that began.
  state_hash      bytea       NOT NULL UNIQUE,
  browser_hash    bytea       NOT NULL,
  -- The connection's own address when the flow began; the provider sends people back there.
  address         text        NOT NULL,
  next_path       text,
  oidc_nonce      text,
  oidc_verifier   text,
  saml_request_id text        UNIQUE,
  -- SAML only: the checked facts wait here until the browser that began collects them.
  ticket_hash     bytea       UNIQUE,
  facts           jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  answered_at     timestamptz,
  finished_at     timestamptz
);

CREATE INDEX sso_flow_expiry_idx ON sso_flow (expires_at);

-- SCIM provisioning for a connection: one bearer token, kept hashed.
CREATE TABLE scim_token (
  connection_id uuid        PRIMARY KEY REFERENCES sso_connection (id) ON DELETE CASCADE,
  token_hash    bytea       NOT NULL UNIQUE,
  created_by    uuid        REFERENCES person (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);

-- The people the provider manages. One who isn't in the workspace is one it turned off.
CREATE TABLE scim_user (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid        NOT NULL REFERENCES sso_connection (id) ON DELETE CASCADE,
  person_id     uuid        NOT NULL REFERENCES person (id) ON DELETE CASCADE,
  external_id   text        CHECK (length(external_id) <= 1024),
  user_name     text        NOT NULL CHECK (length(user_name) BETWEEN 1 AND 320),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connection_id, person_id)
);

CREATE UNIQUE INDEX scim_user_name_idx ON scim_user (connection_id, lower(user_name));
CREATE INDEX scim_user_external_idx ON scim_user (connection_id, external_id);
CREATE INDEX scim_user_person_idx ON scim_user (person_id);

-- How each session began. A connection that goes away leaves its sessions, but they no longer
-- count as single sign-on for the workspace.
ALTER TABLE person_session
  ADD COLUMN signed_in_with    text NOT NULL DEFAULT 'password' CHECK (signed_in_with IN ('password', 'sso')),
  ADD COLUMN sso_connection_id uuid REFERENCES sso_connection (id) ON DELETE SET NULL;

CREATE INDEX person_session_connection_idx ON person_session (sso_connection_id)
  WHERE sso_connection_id IS NOT NULL;
