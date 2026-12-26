-- +goose Up

-- Restore receipts are storage metadata, never metric labels or event payloads.

ALTER TABLE ${DATABASE}.otel_logs
  ADD COLUMN IF NOT EXISTS __clicksec_restore_receipt String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity_version String DEFAULT '';

ALTER TABLE ${DATABASE}.otel_traces
  ADD COLUMN IF NOT EXISTS __clicksec_restore_receipt String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity_version String DEFAULT '';

ALTER TABLE ${DATABASE}.otel_metrics_gauge
  ADD COLUMN IF NOT EXISTS __clicksec_restore_receipt String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity_version String DEFAULT '';

ALTER TABLE ${DATABASE}.otel_metrics_sum
  ADD COLUMN IF NOT EXISTS __clicksec_restore_receipt String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity_version String DEFAULT '';

ALTER TABLE ${DATABASE}.otel_metrics_histogram
  ADD COLUMN IF NOT EXISTS __clicksec_restore_receipt String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity_version String DEFAULT '';

ALTER TABLE ${DATABASE}.otel_metrics_exponential_histogram
  ADD COLUMN IF NOT EXISTS __clicksec_restore_receipt String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity_version String DEFAULT '';

ALTER TABLE ${DATABASE}.otel_metrics_summary
  ADD COLUMN IF NOT EXISTS __clicksec_restore_receipt String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity String DEFAULT '',
  ADD COLUMN IF NOT EXISTS __clicksec_archive_identity_version String DEFAULT '';
