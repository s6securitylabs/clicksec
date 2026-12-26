import mongoose from 'mongoose';
import { z } from 'zod';

import { MAX_PIPELINE_DOCUMENT_BYTES } from '@/pipelines/schema';
import { BaseError, StatusCode } from '@/utils/errors';

export class FleetConfigValidationError extends BaseError {
  readonly issuePaths: string[];

  constructor(issuePaths: string[]) {
    super(
      'FleetConfigValidationError',
      StatusCode.BAD_REQUEST,
      true,
      'Fleet configuration failed validation',
    );
    Object.setPrototypeOf(this, new.target.prototype);
    this.issuePaths = [...new Set(issuePaths)].sort();
  }
}

const ObjectIdSchema = z
  .string()
  .refine(value => mongoose.Types.ObjectId.isValid(value), 'Invalid ObjectId');

const isLowerAlphaNumeric = (character: string) =>
  (character >= 'a' && character <= 'z') ||
  (character >= '0' && character <= '9');

const isRepositoryComponent = (component: string) => {
  if (
    component.length === 0 ||
    !isLowerAlphaNumeric(component[0] ?? '') ||
    !isLowerAlphaNumeric(component.at(-1) ?? '')
  ) {
    return false;
  }

  let previousWasSeparator = false;
  for (const character of component) {
    if (isLowerAlphaNumeric(character)) {
      previousWasSeparator = false;
      continue;
    }
    if (!['.', '_', '-'].includes(character) || previousWasSeparator) {
      return false;
    }
    previousWasSeparator = true;
  }
  return true;
};

const isImmutableRepository = (repository: string) => {
  const components = repository.split('/');
  if (components.some(component => component.length === 0)) {
    return false;
  }

  const registry = components[0] ?? '';
  const colon = registry.indexOf(':');
  if (colon < 0) {
    return components.every(isRepositoryComponent);
  }
  if (components.length < 2 || colon !== registry.lastIndexOf(':')) {
    return false;
  }

  const host = registry.slice(0, colon);
  const port = registry.slice(colon + 1);
  return (
    isRepositoryComponent(host) &&
    port.length > 0 &&
    port.length <= 5 &&
    port[0] !== '0' &&
    [...port].every(character => character >= '0' && character <= '9') &&
    Number(port) <= 65_535 &&
    components.slice(1).every(isRepositoryComponent)
  );
};

export const ImageIntentSchema = z
  .object({
    repository: z.string().min(1).max(255).refine(isImmutableRepository),
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    expectedServiceVersion: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/),
  })
  .strict();

const BoundedObjectSchema = z
  .object({ image: ImageIntentSchema.optional() })
  .catchall(z.unknown())
  .superRefine((value, context) => {
    if (
      Buffer.byteLength(JSON.stringify(value), 'utf8') >
      MAX_PIPELINE_DOCUMENT_BYTES
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Snapshot exceeds 64 KiB',
      });
    }
  });

export const FleetConfigContentSchema = BoundedObjectSchema;

const SelectorLabelsSchema = z
  .record(z.string().min(1).max(128), z.string().max(512))
  .superRefine((labels, context) => {
    if (Object.keys(labels).length > 16) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Selector supports at most 16 labels',
      });
    }
  });

export const RolloutSelectorSchema = z
  .object({
    role: z.enum(['edge', 'gateway']).optional(),
    labels: SelectorLabelsSchema.optional(),
  })
  .strict()
  .superRefine((selector, context) => {
    if (
      selector.role == null &&
      (selector.labels == null || Object.keys(selector.labels).length === 0)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Selector requires a role or label',
      });
    }
  });

export const ActiveRolloutSchema = z
  .object({
    // Legacy operations without a generation cannot certify completion.
    id: ObjectIdSchema.optional(),
    selector: RolloutSelectorSchema,
    fromVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    toVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    createdBy: ObjectIdSchema,
    at: z.date(),
    // Optional only to read pre-snapshot rollouts; those cannot certify success.
    members: z
      .array(
        z
          .object({
            instanceUid: z.string().regex(/^[0-9a-f]{32}$/),
            enrollmentId: ObjectIdSchema,
          })
          .strict(),
      )
      .min(1)
      .max(10_000)
      .optional(),
  })
  .strict();

export const FleetConfigSchema = z
  .object({
    team: ObjectIdSchema,
    schemaVersion: z.literal(1),
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    content: FleetConfigContentSchema,
    lastKnownGoodVersion: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER),
    activeRollout: ActiveRolloutSchema.optional(),
  })
  .strict();

export type FleetConfig = z.infer<typeof FleetConfigSchema>;
export type FleetConfigContent = z.infer<typeof FleetConfigContentSchema>;
export type ImageIntent = z.infer<typeof ImageIntentSchema>;
export type RolloutSelector = z.infer<typeof RolloutSelectorSchema>;
export type ActiveRollout = z.infer<typeof ActiveRolloutSchema>;

export const parseFleetConfig = (input: unknown): FleetConfig => {
  const result = FleetConfigSchema.safeParse(input);
  if (!result.success) {
    throw new FleetConfigValidationError(
      result.error.issues.map(issue => issue.path.join('.')),
    );
  }
  return result.data;
};
