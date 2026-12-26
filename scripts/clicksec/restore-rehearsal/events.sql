-- Made-up events over the last 20 days, in the three kinds of table people search.
SET min_insert_block_size_rows = 20000, min_insert_block_size_bytes = 16000000, max_block_size = 4096;
INSERT INTO default.otel_logs (Timestamp, TraceId, SpanId, SeverityText, SeverityNumber, ServiceName, Body, ResourceAttributes, LogAttributes)
SELECT now64(9) - toIntervalSecond(3600 + number * 8), lower(hex(cityHash64(number, 1))), lower(hex(number)),
  ['INFO', 'INFO', 'INFO', 'WARN', 'ERROR'][number % 5 + 1], [9, 9, 9, 13, 17][number % 5 + 1],
  ['web-shop', 'payments-api', 'vpn-gateway', 'mail-relay'][number % 4 + 1],
  concat('made-up event ', toString(number), ' for user', toString(number % 97), '@example.com'),
  map('host.name', concat('host-', toString(number % 12)), 'k8s.pod.name', concat('pod-', toString(number % 30))),
  map('client.address', concat('192.0.2.', toString(number % 250)), 'http.status', toString(200 + number % 5 * 100))
FROM numbers(200000);
INSERT INTO default.otel_traces (Timestamp, TraceId, SpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, SpanAttributes)
SELECT now64(9) - toIntervalSecond(3600 + number * 30), lower(hex(cityHash64(number, 1))), lower(hex(number)),
  concat('GET /made-up/', toString(number % 20)), 'Server', ['web-shop', 'payments-api'][number % 2 + 1],
  number % 1000 * 1000000, 'Ok', map('http.route', concat('/made-up/', toString(number % 20)))
FROM numbers(50000);
INSERT INTO default.otel_metrics_gauge (TimeUnix, MetricName, ServiceName, Value)
SELECT now64(9) - toIntervalSecond(number * 60), 'made_up.queue.length', 'web-shop', number % 40 FROM numbers(20000);
