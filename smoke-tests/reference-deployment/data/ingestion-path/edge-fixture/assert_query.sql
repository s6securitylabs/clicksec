SELECT ServiceName, SeverityText, Body
FROM default.otel_logs
WHERE ResourceAttributes['suite-id'] = 'reference-deployment'
  AND ResourceAttributes['test-id'] = 'edge-fixture'
ORDER BY Timestamp
FORMAT CSV
