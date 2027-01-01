-- Who writes to each domain, counted by the worker every now and then, for the Senders page. Counting while somebody waits
-- takes too long once there are millions of messages. address '' is the row for the whole sender domain.
CREATE TABLE sender_counts (
  domain_id     uuid NOT NULL REFERENCES domains ON DELETE CASCADE,
  sender_domain text NOT NULL,
  address       text NOT NULL,
  messages      int NOT NULL,
  verified      int NOT NULL,                           -- passed SPF, DKIM or DMARC
  stopped       int NOT NULL,                           -- held or refused, or would have been in monitor mode
  refused       int NOT NULL,
  senders       int NOT NULL,
  recipients    int NOT NULL,
  examples      text[] NOT NULL,
  last_at       timestamptz NOT NULL,
  PRIMARY KEY (domain_id, sender_domain, address)
);
CREATE INDEX ON sender_counts (domain_id) WHERE address = '';
CREATE TABLE sender_count_runs (
  domain_id  uuid PRIMARY KEY REFERENCES domains ON DELETE CASCADE,
  counted_at timestamptz,                               -- NULL: not counted yet
  next_at    timestamptz NOT NULL
);

-- For the cleanup, which works in small steps and has to find the next step without reading everything again.
CREATE INDEX messages_to_expire ON messages (expires_at) WHERE status IN ('held','blocked');
CREATE INDEX messages_released_content ON messages (released_at) WHERE status = 'released' AND content_id IS NOT NULL;
CREATE INDEX messages_ended_content ON messages (expires_at) WHERE status IN ('expired','deleted') AND content_id IS NOT NULL;
CREATE INDEX ON contents (created_at, id);
CREATE INDEX ON outbox (created_at) WHERE message_id IS NULL;

-- For the limits on payment requests, which are checked for every held message.
CREATE INDEX messages_challenged ON messages (received_at, from_addr) WHERE challenge = 'sent';
