SELECT
    Body,
    LogAttributes['ecs.version'],
    LogAttributes['event.severity'],
    LogAttributes['event.module'],
    LogAttributes['host.name'],
    LogAttributes['service.name'],
    ResourceAttributes['host.name'],
    ResourceAttributes['service.name'],
    LogAttributes['hostname'],
    LogAttributes['appname']
FROM default.otel_logs
WHERE LogAttributes['message'] = 'clicksec-phase5-raw-preservation'
  AND LogAttributes['ecs.version'] = '9.4.0'
ORDER BY Timestamp DESC
FORMAT CSV
