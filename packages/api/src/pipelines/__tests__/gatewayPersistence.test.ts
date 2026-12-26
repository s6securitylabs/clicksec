import { readFileSync } from 'node:fs';
import path from 'node:path';

import { isScalar, isSeq, parseDocument } from 'yaml';

it('keeps supervisor incarnation with the reference gateway lifecycle storage across recreation', () => {
  const document = parseDocument(
    readFileSync(
      path.resolve(__dirname, '../../../../../docker-compose.reference.yml'),
      'utf8',
    ),
  );
  const gateway = document.getIn(['services', 'otel-collector', 'volumes']);
  const mounts = isSeq(gateway)
    ? gateway.items.map(item => (isScalar(item) ? item.value : undefined))
    : [];
  expect(mounts).toContain(
    'ref_otel_gateway_queues:/var/lib/clicksec/queues/gateway',
  );
  expect(mounts).toContain(
    'ref_otel_gateway_supervisor:/etc/otel/supervisor-data',
  );
  expect(document.hasIn(['volumes', 'ref_otel_gateway_supervisor'])).toBe(true);
});
