-- AlgoMail Enterprise: the complete schema. docs/ARCHITECTURE.md explains how the tables work together.

CREATE TABLE settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---- What is protected -----------------------------------------------------------------------------------
CREATE TABLE domains (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL UNIQUE CHECK (name = lower(name)),
  active            boolean NOT NULL DEFAULT true,
  -- monitor: deliver everything and only record what would have happened. For a safe first week.
  mode              text NOT NULL DEFAULT 'monitor' CHECK (mode IN ('monitor','enforce')),
  -- Smart hosts, tried in order.
  backend_hosts     text[] NOT NULL CHECK (cardinality(backend_hosts) BETWEEN 1 AND 10),
  backend_port      int NOT NULL DEFAULT 25 CHECK (backend_port BETWEEN 1 AND 65535),
  backend_tls       text NOT NULL DEFAULT 'verify' CHECK (backend_tls IN ('verify','require','opportunistic')),
  backend_user      text NOT NULL DEFAULT '',
  backend_password  text NOT NULL DEFAULT '',           -- encrypted with a key derived from APP_SECRET
  -- probe: ask the backend with RCPT TO. list: only mailboxes known here. any: accept every address.
  recipient_check   text NOT NULL DEFAULT 'probe' CHECK (recipient_check IN ('probe','list','any')),
  pay_to_algorand   text NOT NULL DEFAULT '',
  postage_usdc      numeric(20,6) CHECK (postage_usdc > 0),   -- NULL: USDC is not offered
  postage_algo      numeric(20,6) CHECK (postage_algo > 0),   -- NULL: ALGO is not offered
  challenge_enabled boolean NOT NULL DEFAULT true,
  challenge_note    text NOT NULL DEFAULT '',
  hold_days         int NOT NULL DEFAULT 14 CHECK (hold_days BETWEEN 1 AND 90),
  learn_scope       text NOT NULL DEFAULT 'domain' CHECK (learn_scope IN ('domain','user')),
  allow_after_payment boolean NOT NULL DEFAULT false,
  users_can_release boolean NOT NULL DEFAULT true,
  users_can_set_postage boolean NOT NULL DEFAULT true,
  digest_enabled    boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Recipients with settings of their own. Rows appear by themselves when the backend confirms an address.
CREATE TABLE mailboxes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id     uuid NOT NULL REFERENCES domains ON DELETE CASCADE,
  local_part    text NOT NULL CHECK (local_part = lower(local_part)),
  display_name  text NOT NULL DEFAULT '',
  active        boolean NOT NULL DEFAULT true,          -- false: mail to it is refused
  -- off: strangers write to this address for free (sales@, support@). Block lists and spam checks still apply.
  postage_mode  text NOT NULL DEFAULT 'inherit' CHECK (postage_mode IN ('inherit','custom','off')),
  postage_usdc  numeric(20,6) CHECK (postage_usdc > 0),
  postage_algo  numeric(20,6) CHECK (postage_algo > 0),
  digest        boolean NOT NULL DEFAULT true,
  digest_at     timestamptz,
  source        text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','import','discovered')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (domain_id, local_part),
  CHECK (postage_mode <> 'custom' OR num_nonnulls(postage_usdc, postage_algo) > 0)
);

-- Answers of the backend to "does this address exist?"
CREATE TABLE recipient_checks (
  address    text PRIMARY KEY,
  found      boolean NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);

-- ---- Who may write for free, and who may not -------------------------------------------------------------
CREATE TABLE list_entries (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- mailbox_id set: that user. Only domain_id set: one domain. Both NULL: the whole organization.
  domain_id             uuid REFERENCES domains ON DELETE CASCADE,
  mailbox_id            uuid REFERENCES mailboxes ON DELETE CASCADE,
  action                text NOT NULL CHECK (action IN ('allow','block')),
  kind                  text NOT NULL CHECK (kind IN ('address','domain','pattern')),
  value                 text NOT NULL CHECK (value = lower(value)),
  like_value            text,                           -- the pattern as a LIKE expression
  include_subdomains    boolean NOT NULL DEFAULT false,
  -- A From address is trivial to forge, so an allow entry normally counts only when SPF/DKIM/DMARC prove it.
  allow_unauthenticated boolean NOT NULL DEFAULT false,
  locked                boolean NOT NULL DEFAULT false,  -- users cannot override it
  note                  text NOT NULL DEFAULT '',
  created_by            text NOT NULL DEFAULT '',
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (domain_id, mailbox_id, kind, value),
  CHECK (mailbox_id IS NULL OR (domain_id IS NOT NULL AND NOT locked)),
  CHECK ((kind = 'pattern') = (like_value IS NOT NULL))
);
CREATE INDEX ON list_entries (value);
CREATE INDEX ON list_entries (mailbox_id);

-- People the company has written to. Kept apart from the lists: added by machine, weaker than any block entry.
CREATE TABLE correspondents (
  id         bigserial PRIMARY KEY,
  domain_id  uuid NOT NULL REFERENCES domains ON DELETE CASCADE,
  mailbox_id uuid REFERENCES mailboxes ON DELETE CASCADE,   -- NULL: counts for everybody in the domain
  address    text NOT NULL,
  source     text NOT NULL CHECK (source IN ('sent','import','paid')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (domain_id, mailbox_id, address)
);
CREATE INDEX ON correspondents (address);

-- Hashes of the Message-IDs of mail the company sent, to recognise answers, bounces and other gateways' challenges.
CREATE TABLE sent_refs (
  ref  bytea PRIMARY KEY,
  at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON sent_refs (at);

-- ---- Mail ------------------------------------------------------------------------------------------------
-- The bytes of a message, stored once however many recipients it has.
CREATE TABLE contents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  raw          bytea NOT NULL,
  auth_headers text NOT NULL DEFAULT '',                -- Authentication-Results and ARC set, put on top when relaying
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE messages (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id      uuid NOT NULL REFERENCES domains ON DELETE CASCADE,
  mailbox_id     uuid REFERENCES mailboxes ON DELETE SET NULL,
  content_id     uuid REFERENCES contents ON DELETE SET NULL,
  source         text NOT NULL CHECK (source IN ('smtp','x402')),
  -- settling: an x402 payment was handed to the facilitator and its outcome is not known yet
  status         text NOT NULL CHECK (status IN ('held','settling','released','blocked','expired','deleted')),
  reason         text NOT NULL DEFAULT '',              -- why it is held or blocked, in words
  release_reason text,
  rcpt_addr      text NOT NULL,
  rcpt_base      text NOT NULL,                         -- without +tag
  env_from       text NOT NULL DEFAULT '',
  from_addr      text NOT NULL DEFAULT '',
  from_name      text NOT NULL DEFAULT '',
  subject        text NOT NULL DEFAULT '',
  header_msgid   text,
  size           int NOT NULL,
  client_ip      text,
  fingerprint    bytea,                                 -- same message, same recipient: a retry, not new mail
  auth_ok        boolean NOT NULL DEFAULT false,
  auth           jsonb NOT NULL DEFAULT '{}',
  spam_score     numeric(6,1) NOT NULL DEFAULT 0,
  spam_reasons   jsonb NOT NULL DEFAULT '[]',
  postage_usdc   numeric(20,6),                         -- the postage when it arrived
  postage_algo   numeric(20,6),
  challenge      text,                                  -- 'sent', or why no payment link was mailed
  received_at    timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz,
  released_at    timestamptz
);
CREATE INDEX ON messages (received_at DESC);
CREATE INDEX ON messages (status, received_at DESC);
CREATE INDEX ON messages (mailbox_id, received_at DESC);
CREATE INDEX ON messages (domain_id, received_at DESC);
CREATE INDEX ON messages (from_addr, received_at DESC);
CREATE INDEX ON messages (content_id);
CREATE INDEX ON messages (fingerprint);

-- ---- Payments --------------------------------------------------------------------------------------------
-- The exact amounts shown to a payer. A payment is measured against these, not against the current postage.
CREATE TABLE quotes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL REFERENCES messages ON DELETE CASCADE,
  network    text NOT NULL,                             -- CAIP-2
  asset_id   text NOT NULL,                             -- '0' is ALGO
  symbol     text NOT NULL,
  decimals   int NOT NULL,
  amount     numeric(40,0) NOT NULL,                    -- atomic units
  pay_to     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, network, asset_id, pay_to)
);
CREATE INDEX ON quotes (pay_to);

CREATE TABLE payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id      uuid REFERENCES messages ON DELETE SET NULL,
  method          text NOT NULL CHECK (method IN ('x402','onchain')),
  status          text NOT NULL CHECK (status IN ('settling','confirmed','failed')),
  network         text NOT NULL,
  asset_id        text NOT NULL,
  symbol          text NOT NULL,
  decimals        int NOT NULL,
  amount          numeric(40,0) NOT NULL,
  payer           text,
  pay_to          text NOT NULL,
  txid            text,
  payload_hash    bytea UNIQUE,                         -- x402: one signed payload can pay once
  confirmed_round bigint,                               -- set once we saw it on chain ourselves
  error           text,
  receipt         jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  confirmed_at    timestamptz
);
CREATE UNIQUE INDEX ON payments (network, txid) WHERE txid IS NOT NULL AND status <> 'failed';
CREATE INDEX ON payments (message_id);
CREATE INDEX ON payments (created_at DESC);

-- The 0.1 ALGO service fee that comes with each postage payment on Algorand.
CREATE TABLE service_fees (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id      uuid REFERENCES messages ON DELETE SET NULL,
  network         text NOT NULL,
  txid            text NOT NULL,
  payer           text NOT NULL,
  pay_to          text NOT NULL,
  amount          numeric(40,0) NOT NULL,               -- microALGO
  confirmed_round bigint,
  via             text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network, txid)
);
CREATE INDEX ON service_fees (message_id);

-- ---- Outgoing work ---------------------------------------------------------------------------------------
-- relay: the original to the backend. The others are notices that the gateway writes itself.
CREATE TABLE outbox (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id      uuid REFERENCES messages ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('relay','challenge','bounce','login','digest','admin_invite')),
  rcpt            text NOT NULL,
  data            jsonb NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','bounced')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  response        text,                                 -- what the backend said when it took the message
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  queued_at       timestamptz NOT NULL DEFAULT now(),   -- retries are counted from here
  sent_at         timestamptz
);
CREATE INDEX ON outbox (next_attempt_at) WHERE status = 'queued';
-- One relay job, one challenge and one bounce per message, whatever path asks for it.
CREATE UNIQUE INDEX outbox_once ON outbox (message_id, kind) WHERE message_id IS NOT NULL;

-- ---- Access ----------------------------------------------------------------------------------------------
CREATE TABLE admins (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE CHECK (email = lower(email)),
  display_name  text NOT NULL DEFAULT '',
  role          text NOT NULL DEFAULT 'admin' CHECK (role IN ('admin','viewer')),
  password_hash text,
  totp_secret   text,                                   -- encrypted; set once the first code was confirmed
  totp_step     bigint NOT NULL DEFAULT 0,              -- last used time step, so a code works once
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE admin_invites (
  token_hash bytea PRIMARY KEY,
  admin_id   uuid NOT NULL REFERENCES admins ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
-- Employees sign in with a link sent to their own mailbox, so they need no password here.
CREATE TABLE login_links (
  token_hash bytea PRIMARY KEY,
  address    text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY,
  admin_id   uuid REFERENCES admins ON DELETE CASCADE,
  mailbox_id uuid REFERENCES mailboxes ON DELETE CASCADE,
  ip         text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (num_nonnulls(admin_id, mailbox_id) = 1)
);
CREATE TABLE api_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  role       text NOT NULL DEFAULT 'admin' CHECK (role IN ('admin','viewer')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  used_at    timestamptz
);

-- ---- Operation -------------------------------------------------------------------------------------------
CREATE TABLE counters (
  day date NOT NULL DEFAULT current_date,
  key text NOT NULL,
  n   bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key)
);
CREATE TABLE heartbeats (
  name  text PRIMARY KEY,
  at    timestamptz NOT NULL DEFAULT now(),
  error text
);
CREATE TABLE audit_log (
  id     bigserial PRIMARY KEY,
  at     timestamptz NOT NULL DEFAULT now(),
  actor  text NOT NULL,
  action text NOT NULL,
  target text NOT NULL DEFAULT '',
  detail jsonb NOT NULL DEFAULT '{}',
  ip     text
);
CREATE INDEX ON audit_log (at DESC);
CREATE FUNCTION audit_is_append_only() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_is_append_only();
