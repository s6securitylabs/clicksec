import mongoose from 'mongoose';

import { evaluatedFindingCorrelationContext } from '@/controllers/caseFindingCorrelationContext';
import Case from '@/models/case';

it('retains two-stage candidate contexts and the executed clock across the actual Case schema', async () => {
  const correlationContext = evaluatedFindingCorrelationContext(
    {
      where: 'action = 1',
      whereLanguage: 'sql',
      filters: [],
      configuration: { select: 'Body AS action' },
    },
    {
      shape: 'same-entity-window.v1',
      withinMinutes: 2,
      entityExpression: 'actor',
      secondWhere: 'action:2',
      secondWhereLanguage: 'lucene',
    },
    'entity:alice',
    600000,
    660000,
  );
  const doc = new Case({
    team: new mongoose.Types.ObjectId(),
    name: 'Owned investigation',
    findings: [
      {
        alertId: new mongoose.Types.ObjectId(),
        name: 'Original finding',
        version: 3,
        addedAt: new Date(),
        searchContext: correlationContext.second,
        sourceSnapshot: {
          connectionId: 'owned',
          databaseName: 'd',
          tableName: 't',
          kind: 'log',
          timestampValueExpression: 'Timestamp',
        },
        correlationContext,
      },
    ],
  });
  await doc.validate();
  expect(doc.toObject().findings?.[0]).toMatchObject({
    correlationContext,
    sourceSnapshot: { timestampValueExpression: 'Timestamp' },
  });
});
