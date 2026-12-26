import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';

import { PipelineModel } from '@/models/pipeline';
import { PipelineSchema } from '@/pipelines/schema';

/**
 * The API checks a pipeline with zod and then stores it with mongoose. The
 * model refuses fields it does not know, so one that only the rules know is a
 * server error on save (#82). This walks both and compares every field.
 */
type Fields = Map<string, Set<string>>;

const add = (fields: Fields, path: string, values: Iterable<unknown> = []) => {
  const known = fields.get(path) ?? new Set<string>();
  for (const value of values) known.add(String(value));
  fields.set(path, known);
};

const rulesFields = (
  type: z.ZodTypeAny,
  path = '',
  fields: Fields = new Map(),
) => {
  if (type instanceof z.ZodEffects) rulesFields(type.innerType(), path, fields);
  else if (
    type instanceof z.ZodOptional ||
    type instanceof z.ZodNullable ||
    type instanceof z.ZodDefault
  )
    rulesFields(type._def.innerType, path, fields);
  else if (
    type instanceof z.ZodUnion ||
    type instanceof z.ZodDiscriminatedUnion
  )
    for (const option of type.options) rulesFields(option, path, fields);
  else if (type instanceof z.ZodArray) rulesFields(type.element, path, fields);
  else if (type instanceof z.ZodObject)
    for (const [key, value] of Object.entries<z.ZodTypeAny>(type.shape))
      rulesFields(value, path === '' ? key : `${path}.${key}`, fields);
  else if (type instanceof z.ZodEnum) add(fields, path, type.options);
  else if (type instanceof z.ZodLiteral) add(fields, path, [type.value]);
  else if (
    type instanceof z.ZodString ||
    type instanceof z.ZodNumber ||
    type instanceof z.ZodBoolean
  )
    add(fields, path);
  else
    throw new Error(`Teach this test about ${type._def.typeName} at ${path}`);
  return fields;
};

const modelFields = (
  schema: Schema,
  prefix = '',
  fields: Fields = new Map(),
) => {
  schema.eachPath((key, type) => {
    const path = `${prefix}${key}`;
    if (type.schema != null) modelFields(type.schema, `${path}.`, fields);
    else {
      // A list of plain values keeps its rules on the item type.
      const item = Reflect.get(type, 'caster') ?? type;
      add(fields, path, item.options?.enum ?? []);
    }
  });
  return fields;
};

describe('the stored pipeline model and the API rules', () => {
  const rules = rulesFields(PipelineSchema);
  const model = modelFields(PipelineModel.schema);

  it('finds the nested fields it is meant to compare', () => {
    for (const path of [
      'routes.when.values',
      'routes.continueMatching',
      'sources.tls.client.key.secretRef.name',
      'destinations.topics.logs',
      'processors.attributes.key',
    ])
      expect([...rules.keys()]).toContain(path);
  });

  it('stores every field the rules accept', () => {
    expect([...rules.keys()].filter(path => !model.has(path))).toEqual([]);
  });

  it('allows every fixed choice the rules accept', () => {
    const refused = [...rules].flatMap(([path, choices]) => {
      const allowed = model.get(path);
      return allowed == null || allowed.size === 0
        ? []
        : [...choices]
            .filter(choice => !allowed.has(choice))
            .map(choice => `${path}: ${choice}`);
    });
    expect(refused).toEqual([]);
  });

  it('accepts the longest route condition the rules accept', () => {
    const definition = {
      schemaVersion: 1,
      version: 1,
      name: 'Longest condition',
      enabled: false,
      target: { role: 'edge' },
      sources: [{ name: 'otlp-in', kind: 'otlp' }],
      processors: [],
      routes: [
        {
          from: 'otlp-in',
          to: 'file',
          when: {
            scope: 'resource',
            attribute: 'a'.repeat(128),
            values: Array.from({ length: 16 }, (_, index) =>
              String(index).padStart(256, 'v'),
            ),
          },
          continueMatching: false,
        },
      ],
      destinations: [
        {
          destinationId: '60000000-0000-4000-8000-000000000001',
          name: 'file',
          kind: 'file',
          enabled: true,
          signals: ['logs'],
          format: 'json',
        },
      ],
    };
    expect(PipelineSchema.safeParse(definition).success).toBe(true);
    expect(
      new PipelineModel({
        ...definition,
        team: new mongoose.Types.ObjectId(),
      }).validateSync(),
    ).toBeUndefined();
  });
});
