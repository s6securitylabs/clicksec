-- +goose Up
-- Shared, operator-managed intelligence. Independent of telemetry tables.
CREATE TABLE IF NOT EXISTS default.threat_indicators
(
  value String,
  type LowCardinality(String),
  source LowCardinality(String),
  tags Array(String),
  confidence UInt8,
  first_seen DateTime64(3, 'UTC'),
  last_seen DateTime64(3, 'UTC'),
  expires_at DateTime64(3, 'UTC'),
  ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
  misp_event_id String,
  misp_attribute_uuid String,
  to_ids Bool
)
ENGINE = ReplacingMergeTree(last_seen)
ORDER BY (type, value, source)
TTL toDateTime(expires_at) + INTERVAL 7 DAY DELETE;
