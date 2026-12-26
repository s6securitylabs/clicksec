import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
const users = readFileSync(new URL('../../../docker/clickhouse/local/users.xml', import.meta.url), 'utf8');
test('routine queries retain query logging but avoid per-processor profiling and sample stacks at ten seconds', () => {
  assert.match(users, /<log_queries>1<\/log_queries>/);
  assert.match(users, /<log_processors_profiles>0<\/log_processors_profiles>/);
  assert.match(users, /<query_profiler_cpu_time_period_ns>10000000000<\/query_profiler_cpu_time_period_ns>/);
  assert.match(users, /<query_profiler_real_time_period_ns>10000000000<\/query_profiler_real_time_period_ns>/);
});

const compose = readFileSync(new URL('../../../docker-compose.reference.yml', import.meta.url), 'utf8');
test('gateway and edge logs default to info independently of app debug settings', () => {
  assert.equal((compose.match(/HYPERDX_LOG_LEVEL: \$\{CLICKSEC_COLLECTOR_LOG_LEVEL:-info\}/g) || []).length, 2);
});

// The 31 October production tuning (issue #13) raised the gateway flush from
// 100 ms to 1 s. Production runs on this file, so an upgrade must keep it.
test('gateway and edge flush batches every second by default', () => {
  assert.equal((compose.match(/HYPERDX_OTEL_BATCH_TIMEOUT: \$\{CLICKSEC_COLLECTOR_BATCH_TIMEOUT:-1s\}/g) || []).length, 2);
  assert.doesNotMatch(compose, /HYPERDX_OTEL_BATCH_TIMEOUT: 100ms/);
});

const config = readFileSync(new URL('../../../docker/clickhouse/local/config.xml', import.meta.url), 'utf8');
test('system diagnostics have finite retention without changing event retention', () => {
  for (const name of ['query_log', 'metric_log', 'asynchronous_metric_log', 'part_log', 'query_thread_log', 'query_views_log', 'crash_log']) {
    const section = config.split(`<${name}>`)[1].split(`</${name}>`)[0];
    assert.match(section, /<ttl>event_date \+ INTERVAL 7 DAY DELETE<\/ttl>/, name);
  }
  for (const name of ['trace_log', 'processors_profile_log']) {
    const section = config.split(`<${name}>`)[1].split(`</${name}>`)[0];
    assert.match(section, /<ttl>event_date \+ INTERVAL 2 DAY DELETE<\/ttl>/, name);
  }
  assert.match(config.split('<opentelemetry_span_log>')[1].split('</opentelemetry_span_log>')[0], /ttl finish_date \+ INTERVAL 2 DAY DELETE/i);
});

test('diagnostic expiration removes expired rows from mixed monthly parts with an hourly eligibility cadence', () => {
  for (const name of ['query_log', 'metric_log', 'asynchronous_metric_log', 'part_log', 'query_thread_log', 'query_views_log', 'crash_log', 'trace_log', 'processors_profile_log']) {
    const section = config.split(`<${name}>`)[1].split(`</${name}>`)[0];
    assert.match(section, /<settings>ttl_only_drop_parts=0, merge_with_ttl_timeout=3600<\/settings>/, name);
  }
  const section = config.split('<opentelemetry_span_log>')[1].split('</opentelemetry_span_log>')[0];
  assert.match(section, /settings ttl_only_drop_parts=0, merge_with_ttl_timeout=3600/i);
});
