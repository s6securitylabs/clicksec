-- PostgreSQL 19 tables for notifications. A design, not a migration.
-- Run on PostgreSQL 19.0 on 25 December 2026.

CREATE DOMAIN object_id AS text CHECK (VALUE ~ '^[0-9a-f]{24}$');
-- Stand-ins for tables that part 2 designs.
CREATE TABLE teams (id object_id PRIMARY KEY);
CREATE TABLE alerts (id object_id PRIMARY KEY, team_id object_id NOT NULL REFERENCES teams, UNIQUE (team_id, id));
CREATE TABLE secrets (id object_id PRIMARY KEY, team_id object_id NOT NULL REFERENCES teams, UNIQUE (team_id, id));

CREATE TABLE notification_channels (
  id object_id PRIMARY KEY,
  team_id object_id NOT NULL REFERENCES teams,
  kind text NOT NULL CHECK (kind IN ('slack','generic','incidentio','email','apprise')),
  name text NOT NULL, description text,
  enabled boolean NOT NULL DEFAULT true,
  summary text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}',
  secret_id object_id NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT now(), updated_at timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (team_id, kind, name), UNIQUE (team_id, id),
  FOREIGN KEY (team_id, secret_id) REFERENCES secrets (team_id, id)
);
CREATE TABLE notification_routes (
  id object_id PRIMARY KEY,
  team_id object_id NOT NULL REFERENCES teams,
  urgency text NOT NULL CHECK (urgency IN ('critical','warning')),
  wait_minutes integer NOT NULL CHECK (wait_minutes BETWEEN 0 AND 1440),
  repeat_hours integer CHECK (repeat_hours BETWEEN 1 AND 168), -- null: never
  UNIQUE (team_id, urgency), UNIQUE (team_id, id)
);
CREATE TABLE notification_route_channels (
  team_id object_id NOT NULL, route_id object_id NOT NULL, channel_id object_id NOT NULL,
  PRIMARY KEY (route_id, channel_id),
  FOREIGN KEY (team_id, route_id) REFERENCES notification_routes (team_id, id) ON DELETE CASCADE,
  FOREIGN KEY (team_id, channel_id) REFERENCES notification_channels (team_id, id) ON DELETE RESTRICT
);
-- What the reader sees as one item: a problem on its own, or many together.
CREATE TABLE notification_notices (
  id object_id PRIMARY KEY,
  team_id object_id NOT NULL REFERENCES teams,
  source text NOT NULL, -- 'alert:<id>' or 'health:<check>', without the group
  combined boolean NOT NULL,
  opened_at timestamptz(3) NOT NULL, last_message_at timestamptz(3) NOT NULL,
  closed_at timestamptz(3), message_count integer NOT NULL DEFAULT 1, expires_at timestamptz(3),
  UNIQUE (team_id, id)
);
CREATE UNIQUE INDEX one_open_combined_notice ON notification_notices (team_id, source) WHERE combined AND closed_at IS NULL;
CREATE INDEX notices_open ON notification_notices (team_id, source) WHERE closed_at IS NULL;
CREATE INDEX notices_expiry ON notification_notices (expires_at) WHERE expires_at IS NOT NULL;
-- Who heard of it. Kept longer than the deliveries, for the recovery.
CREATE TABLE notification_notice_destinations (
  team_id object_id NOT NULL, notice_id object_id NOT NULL, channel_id object_id NOT NULL,
  target text NOT NULL DEFAULT '',
  channel_name text NOT NULL, channel_kind text NOT NULL,
  reached boolean NOT NULL, -- a message arrived there, or may have
  PRIMARY KEY (notice_id, channel_id, target),
  FOREIGN KEY (team_id, notice_id) REFERENCES notification_notices (team_id, id) ON DELETE CASCADE,
  FOREIGN KEY (team_id, channel_id) REFERENCES notification_channels (team_id, id) ON DELETE CASCADE
);
CREATE TABLE notification_problems (
  id object_id PRIMARY KEY,
  team_id object_id NOT NULL REFERENCES teams,
  source_key text NOT NULL,
  alert_id object_id,
  group_name text NOT NULL DEFAULT '', title text NOT NULL,
  grouping text NOT NULL DEFAULT '', -- what the alert grouped by; a change ends the problem
  urgency text CHECK (urgency IN ('critical','warning')),
  opened_at timestamptz(3) NOT NULL, last_seen_at timestamptz(3) NOT NULL,
  notice_id object_id, announced_at timestamptz(3), closed_at timestamptz(3),
  close_reason text CHECK (close_reason IN ('recovered','stopped')),
  expires_at timestamptz(3),
  CHECK ((notice_id IS NULL) = (announced_at IS NULL)),
  CHECK ((closed_at IS NULL) = (close_reason IS NULL)), UNIQUE (team_id, id),
  FOREIGN KEY (team_id, alert_id) REFERENCES alerts (team_id, id) ON DELETE SET NULL (alert_id),
  FOREIGN KEY (team_id, notice_id) REFERENCES notification_notices (team_id, id)
);
CREATE UNIQUE INDEX one_open_problem ON notification_problems (team_id, source_key) WHERE closed_at IS NULL;
CREATE INDEX problems_notice ON notification_problems (notice_id) WHERE closed_at IS NULL;
CREATE INDEX problems_expiry ON notification_problems (expires_at) WHERE expires_at IS NOT NULL;
CREATE TABLE notification_messages (
  id object_id PRIMARY KEY,
  team_id object_id NOT NULL, notice_id object_id,
  number integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('problem','reminder','recovery','stopped','test')),
  title text NOT NULL, body text NOT NULL, link text, details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz(3) NOT NULL DEFAULT now(), expires_at timestamptz(3),
  UNIQUE (notice_id, number), UNIQUE (team_id, id),
  CHECK ((kind = 'test') = (notice_id IS NULL)),
  FOREIGN KEY (team_id, notice_id) REFERENCES notification_notices (team_id, id) ON DELETE CASCADE
);
CREATE TABLE notification_deliveries (
  id object_id PRIMARY KEY,
  team_id object_id NOT NULL, message_id object_id NOT NULL,
  notice_id object_id, message_number integer NOT NULL,
  channel_id object_id,
  channel_name text NOT NULL, channel_kind text NOT NULL,
  target text NOT NULL DEFAULT '',
  priority smallint NOT NULL,
  state text NOT NULL CHECK (state IN ('queued','sending','sent','failed','uncertain','cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz(3), give_up_at timestamptz(3) NOT NULL,
  token uuid, lease_until timestamptz(3), handed_over_at timestamptz(3),
  finished_at timestamptz(3), result_code text, expires_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (message_id, channel_id, target), UNIQUE (team_id, id),
  CHECK (state <> 'sending' OR (token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK (state <> 'queued' OR next_attempt_at IS NOT NULL),
  FOREIGN KEY (team_id, channel_id) REFERENCES notification_channels (team_id, id) ON DELETE SET NULL (channel_id),
  FOREIGN KEY (team_id, message_id) REFERENCES notification_messages (team_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX one_send_per_channel ON notification_deliveries (channel_id) WHERE state = 'sending';
CREATE INDEX deliveries_due ON notification_deliveries (priority, next_attempt_at, id) WHERE state = 'queued';
CREATE INDEX deliveries_open_order ON notification_deliveries (notice_id, channel_id, target, message_number) WHERE state IN ('queued','sending');
CREATE INDEX deliveries_expiry ON notification_deliveries (expires_at) WHERE expires_at IS NOT NULL;
CREATE TABLE notification_attempts (
  id object_id PRIMARY KEY, team_id object_id NOT NULL, delivery_id object_id NOT NULL,
  number integer NOT NULL, started_at timestamptz(3) NOT NULL, ended_at timestamptz(3),
  outcome text CHECK (outcome IN ('sent','not_sent','uncertain')), result_code text, requested_by object_id,
  UNIQUE (delivery_id, number),
  FOREIGN KEY (team_id, delivery_id) REFERENCES notification_deliveries (team_id, id) ON DELETE CASCADE
);
CREATE TABLE health_checks (
  team_id object_id NOT NULL REFERENCES teams, check_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('ok','problem','unknown')),
  value jsonb NOT NULL DEFAULT '{}', checked_at timestamptz(3) NOT NULL, state_since timestamptz(3) NOT NULL,
  PRIMARY KEY (team_id, check_key)
);
