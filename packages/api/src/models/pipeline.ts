import {
  MAX_PROCESSOR_VALUES,
  PARAMETERISED_PROCESSOR_PRESETS,
} from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';
import mongoose, { Model, Schema } from 'mongoose';
import { validate as isUuid } from 'uuid';

import { PROCESSOR_PRESET_NAMES } from '@/pipelines/presets';
import type { PipelineDefinition } from '@/pipelines/schema';

export type IPipeline = PipelineDefinition & {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  tombstonedAt?: Date;
  /** Unused. Kept so pipelines stored by older releases still load (#32). */
  nativeUsagePlanNonce?: string;
  evaluationPreviewDraft?: boolean;
  /** Unused, like nativeUsagePlanNonce. */
  nativeRetainedSourceProfile?: string;
};

export type PipelineModelType = Model<IPipeline> & {
  getVersionHistoryEntityKind: () => 'pipeline';
};

const strictSubdocument = {
  _id: false,
  strict: 'throw' as const,
  minimize: false,
};

const secretRefSchema = new Schema(
  {
    kind: { type: String, enum: ['env'], required: true },
    name: {
      type: String,
      required: true,
      match: /^[A-Z][A-Z0-9_]{0,63}$/,
    },
  },
  strictSubdocument,
);

const passwordRefSchema = new Schema(
  { secretRef: { type: secretRefSchema, required: true } },
  strictSubdocument,
);

const saslSchema = new Schema(
  {
    mechanism: {
      type: String,
      enum: ['plain', 'scram_sha_256', 'scram_sha_512'],
      required: true,
    },
    username: { type: String, required: true, maxlength: 256 },
    password: { type: passwordRefSchema, required: true },
  },
  strictSubdocument,
);

// An empty object is meaningful here: it turns TLS on with the system's own
// trusted certificates. See `minimize` on the pipeline schema.
const sourceTlsSchema = new Schema(
  {
    ca: { type: passwordRefSchema, required: false },
    client: {
      type: new Schema(
        {
          certificate: { type: passwordRefSchema, required: true },
          key: { type: passwordRefSchema, required: true },
        },
        strictSubdocument,
      ),
      required: false,
    },
  },
  strictSubdocument,
);

const sourceSchema = new Schema(
  {
    name: { type: String, required: true, maxlength: 64 },
    kind: {
      type: String,
      enum: [
        'syslog',
        'filelog',
        'journald',
        'windowseventlog',
        'kafka',
        'webhook',
        'kubernetes',
        'hostmetrics',
        'otlp',
      ],
      required: true,
    },
    protocol: { type: String, enum: ['tcp', 'udp'], required: false },
    format: {
      type: String,
      enum: ['rfc3164', 'rfc5424'],
      required: false,
    },
    listenPort: { type: Number, min: 1024, max: 65535, required: false },
    include: {
      type: [{ type: String, maxlength: 4096 }],
      required: false,
      default: undefined,
      validate: (values: string[]) => values.length <= 16,
    },
    units: {
      type: [{ type: String, maxlength: 256 }],
      required: false,
      default: undefined,
      validate: (values: string[]) => values.length <= 16,
    },
    startAt: { type: String, enum: ['beginning', 'end'], required: false },
    channel: { type: String, maxlength: 256, required: false },
    brokers: {
      type: [{ type: String, maxlength: 259 }],
      required: false,
      default: undefined,
      validate: (values: string[]) => values.length <= 16,
    },
    topic: { type: String, maxlength: 249, required: false },
    encoding: {
      type: String,
      enum: ['otlp_proto', 'otlp_json', 'raw', 'text'],
      required: false,
    },
    initialOffset: {
      type: String,
      enum: ['earliest', 'latest'],
      required: false,
    },
    tls: { type: sourceTlsSchema, required: false },
    sasl: { type: saslSchema, required: false },
    path: { type: String, maxlength: 128, required: false },
    mode: {
      type: String,
      enum: ['cluster', 'kubelet'],
      required: false,
    },
    scrapers: {
      type: [
        {
          type: String,
          enum: [
            'cpu',
            'disk',
            'filesystem',
            'load',
            'memory',
            'network',
            'paging',
            'processes',
          ],
        },
      ],
      required: false,
      default: undefined,
      validate: (values: string[]) => values.length <= 8,
    },
  },
  strictSubdocument,
);

const processorAttributeSchema = new Schema(
  {
    key: { type: String, required: true, maxlength: 128 },
    value: { type: String, required: true, maxlength: 256 },
  },
  strictSubdocument,
);

// Parameters are validated by the shared typed schema before any write and
// again on every read. Arrays default to undefined so a parameterless preset
// never acquires fields its strict schema would refuse.
function optionalArray<T>(type: T) {
  return {
    type: [type],
    required: false,
    default: undefined,
    validate: (values: unknown[]) => values.length <= MAX_PROCESSOR_VALUES,
  };
}

const processorSchema = new Schema(
  {
    preset: {
      type: String,
      enum: [...PROCESSOR_PRESET_NAMES, ...PARAMETERISED_PROCESSOR_PRESETS],
      required: true,
    },
    scope: { type: String, enum: ['record', 'resource'], required: false },
    attribute: { type: String, required: false, maxlength: 128 },
    values: optionalArray(String),
    percentage: { type: Number, required: false },
    keyAttribute: { type: String, required: false, maxlength: 128 },
    attributeKeys: optionalArray(String),
    valueClasses: optionalArray(String),
    attributes: optionalArray(processorAttributeSchema),
  },
  strictSubdocument,
);

const routeConditionSchema = new Schema(
  {
    scope: { type: String, enum: ['record', 'resource'], required: true },
    attribute: { type: String, required: true, maxlength: 128 },
    values: {
      type: [{ type: String, maxlength: 256 }],
      required: true,
      validate: (values: unknown[]) =>
        values.length >= 1 && values.length <= 16,
    },
  },
  strictSubdocument,
);

const routeSchema = new Schema(
  {
    from: { type: String, required: true, maxlength: 64 },
    to: { type: String, required: true, maxlength: 64 },
    when: { type: routeConditionSchema, required: false },
    continueMatching: { type: Boolean, required: false },
  },
  strictSubdocument,
);

const destinationSchema = new Schema(
  {
    destinationId: {
      type: String,
      required: false,
      validate: isUuid,
    },
    name: { type: String, required: true, maxlength: 64 },
    kind: {
      type: String,
      enum: [
        'clickhouse',
        'otlp-grpc',
        'otlp-http',
        'kafka',
        'lake-firehose',
        'splunk-hec',
        's3',
        'file',
        'clickhouse-team',
        'gateway-forward',
      ],
      required: true,
    },
    enabled: { type: Boolean, required: false },
    signals: {
      type: [{ type: String, enum: ['logs', 'metrics', 'traces'] }],
      required: false,
      default: undefined,
      validate: (values: string[]) => values.length <= 3,
    },
    endpoint: { type: String, maxlength: 2048, required: false },
    authorization: { type: passwordRefSchema, required: false },
    brokers: {
      type: [{ type: String, maxlength: 265 }],
      required: false,
      default: undefined,
      validate: (values: string[]) => values.length <= 16,
    },
    topics: {
      type: new Schema(
        {
          logs: { type: String, maxlength: 249, required: true },
          metrics: { type: String, maxlength: 249, required: true },
          traces: { type: String, maxlength: 249, required: true },
        },
        strictSubdocument,
      ),
      required: false,
    },
    sasl: { type: saslSchema, required: false },
    token: { type: passwordRefSchema, required: false },
    region: { type: String, maxlength: 64, required: false },
    bucket: { type: String, maxlength: 63, required: false },
    prefix: { type: String, maxlength: 512, required: false },
    format: { type: String, enum: ['json', 'proto'], required: false },
  },
  strictSubdocument,
);

const pipelineSchema = new Schema<IPipeline, PipelineModelType>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
    },
    schemaVersion: { type: Number, enum: [1], required: true },
    version: { type: Number, min: 1, required: true },
    name: { type: String, maxlength: 128, required: true },
    enabled: { type: Boolean, required: true },
    target: {
      type: new Schema(
        { role: { type: String, enum: ['edge', 'gateway'], required: true } },
        strictSubdocument,
      ),
      required: true,
    },
    sources: {
      type: [sourceSchema],
      required: true,
      validate: (values: unknown[]) => values.length <= 8,
    },
    processors: {
      type: [processorSchema],
      required: true,
      validate: (values: unknown[]) => values.length <= 8,
    },
    routes: {
      type: [routeSchema],
      required: true,
      validate: (values: unknown[]) => values.length <= 8,
    },
    destinations: {
      type: [destinationSchema],
      required: true,
      validate: (values: unknown[]) => values.length >= 1 && values.length <= 8,
    },
    tombstonedAt: { type: Date, required: false, default: undefined },
    nativeUsagePlanNonce: { type: String, select: false, maxlength: 36 },
    evaluationPreviewDraft: {
      type: Boolean,
      immutable: true,
      default: undefined,
    },
    nativeRetainedSourceProfile: {
      type: String,
      select: false,
      immutable: true,
    },
  },
  // Mongoose drops empty objects unless told not to, and `tls: {}` on a Kafka
  // source is a real setting.
  { timestamps: true, strict: 'throw', minimize: false },
);

pipelineSchema.index({ team: 1, name: 1 }, { unique: true });
// Only server-marked protected-profile rows participate. The database enforces
// one active owner even when two operators enable pipelines concurrently.
pipelineSchema.index(
  { team: 1, 'target.role': 1 },
  {
    name: 'core_collection_one_active_input',
    unique: true,
    partialFilterExpression: {
      evaluationPreviewDraft: true,
      enabled: true,
      'target.role': 'edge',
    },
  },
);
pipelineSchema.index({ team: 1, _id: 1 });
pipelineSchema.statics.getVersionHistoryEntityKind = () => 'pipeline';

export const PipelineModel = mongoose.model<IPipeline, PipelineModelType>(
  'Pipeline',
  pipelineSchema,
);

export default PipelineModel;
