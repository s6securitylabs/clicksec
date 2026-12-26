SELECT Body
FROM default.otel_logs
WHERE LogAttributes['message'] = 'clicksec-phase5-raw-preservation'
ORDER BY Timestamp
FORMAT CSV
