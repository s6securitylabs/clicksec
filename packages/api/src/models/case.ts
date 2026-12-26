import type { DetectionCorrelation } from '@hyperdx/common-utils/dist/detectionCorrelation';
import mongoose, { Schema } from 'mongoose';

import type { IAlertHistory } from '@/models/alertHistory';
import type { ActiveDetectionHistorySnapshot } from '@/models/versionHistorySchema';

import type { ObjectId } from '.';

export enum CaseStatus {
  OPEN = 'open',
  IN_PROGRESS = 'in_progress',
  CLOSED = 'closed',
}

/**
 * A reference to one piece of evidence. Deliberately a *reference*, not a copy:
 * it records where the event lives and its deterministic ClickSec event id
 * (`clicksec.event_id`, see pipelines/eventIdentity.ts), so the reference
 * survives replay and dedup rather than pointing at a row that moved.
 *
 * Because it is a reference, the underlying event can age out of retention.
 * That case is rendered as unavailable at read time — never silently omitted.
 */
export interface ICaseEvidence {
  sourceId: ObjectId;
  eventId: string;
  /** Event time as known when the evidence was added, for ordering. */
  observedAt?: Date | null;
  /** Set only after a server-owned checked row supplied the event time. */
  observedAtAuthority?: 'checked-row-v1';
  note?: string | null;
  addedBy?: ObjectId;
  addedAt: Date;
  sourceSnapshot?: {
    connectionId: string;
    databaseName: string;
    tableName: string;
    kind: string;
    timestampValueExpression?: string;
    clicksecExactRead?: 'event-id-v1' | 'transport-id-v0';
  };
  contentHash?: string | null;
  identityVersion?: string | null;
  searchContext?: {
    from: number;
    to: number;
    where: string;
    whereLanguage: 'sql' | 'lucene';
    filters?: string;
    select?: string;
  };
  archive?: {
    pipelineId: string;
    manifestId: string;
    signal: 'logs' | 'traces' | 'metrics';
    /** Server-pinned immutable authority; absent on unsupported old refs. */
    manifestHash?: string;
    schemaHash?: string;
  };
}

export interface ICase {
  _id: ObjectId;
  team: ObjectId;
  name: string;
  status: CaseStatus;
  summary?: string | null;
  evidence: ICaseEvidence[];
  findings?: ICaseFinding[];
  createdBy?: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

/** A finding query is metadata, never an asserted telemetry event. */
export interface ICaseFinding {
  alertId: ObjectId;
  alertHistoryId?: ObjectId;
  executionId?: string;
  ruleSnapshot?: ActiveDetectionHistorySnapshot;
  state?: string;
  counts?: number;
  lastValues?: IAlertHistory['lastValues'];
  group?: string;
  fired?: boolean;
  suppressed?: boolean;
  evaluatedAt?: Date;
  executionStatus?: string;
  sourceId?: ObjectId;
  name: string;
  version: number;
  sourceSnapshot?: NonNullable<ICaseEvidence['sourceSnapshot']>;
  searchContext: NonNullable<ICaseEvidence['searchContext']>;
  correlationContext?: DetectionCorrelation & {
    entityValue: string | null;
    first: NonNullable<ICaseEvidence['searchContext']>;
    second: NonNullable<ICaseEvidence['searchContext']>;
  };
  addedAt: Date;
  addedBy?: ObjectId;
}

const searchContextSchema = new Schema(
  {
    from: Number,
    to: Number,
    where: String,
    whereLanguage: String,
    filters: String,
    select: String,
  },
  { _id: false },
);

const correlationContextSchema = new Schema(
  {
    shape: String,
    withinMinutes: Number,
    entityExpression: String,
    secondWhere: String,
    secondWhereLanguage: String,
    entityValue: { type: String, default: null },
    first: { type: searchContextSchema, required: true },
    second: { type: searchContextSchema, required: true },
  },
  { _id: false },
);

const evidenceSchema = new Schema<ICaseEvidence>(
  {
    sourceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Source',
      required: true,
    },
    eventId: { type: String, required: true, maxlength: 512 },
    observedAt: { type: Date, required: false, default: null },
    observedAtAuthority: { type: String, enum: ['checked-row-v1'] },
    note: { type: String, required: false, maxlength: 2048, default: null },
    addedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false,
    },
    addedAt: { type: Date, required: true },
    sourceSnapshot: {
      type: new Schema(
        {
          connectionId: String,
          databaseName: String,
          tableName: String,
          kind: String,
          timestampValueExpression: String,
          clicksecExactRead: String,
        },
        { _id: false },
      ),
      required: false,
    },
    contentHash: { type: String, maxlength: 128, default: null },
    identityVersion: { type: String, maxlength: 128, default: null },
    searchContext: {
      type: searchContextSchema,
      required: false,
    },
    archive: {
      type: new Schema(
        {
          pipelineId: String,
          manifestId: String,
          signal: String,
          manifestHash: String,
          schemaHash: String,
        },
        { _id: false },
      ),
      required: false,
    },
  },
  { _id: false },
);

const caseSchema = new Schema<ICase>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
    },
    name: { type: String, required: true, maxlength: 512 },
    status: {
      type: String,
      enum: Object.values(CaseStatus),
      required: true,
      default: CaseStatus.OPEN,
    },
    summary: { type: String, required: false, maxlength: 8192, default: null },
    evidence: { type: [evidenceSchema], default: [] },
    findings: {
      type: [
        new Schema<ICaseFinding>(
          {
            alertId: { type: Schema.Types.ObjectId, required: true },
            alertHistoryId: { type: Schema.Types.ObjectId },
            executionId: String,
            ruleSnapshot: Schema.Types.Mixed,
            state: String,
            counts: Number,
            lastValues: {
              type: [
                new Schema(
                  {
                    startTime: { type: Date, required: true },
                    count: { type: Number, required: true },
                  },
                  { _id: false },
                ),
              ],
              default: undefined,
            },
            group: String,
            fired: Boolean,
            suppressed: Boolean,
            evaluatedAt: Date,
            executionStatus: String,
            sourceId: { type: Schema.Types.ObjectId, required: false },
            name: { type: String, required: true, maxlength: 512 },
            version: { type: Number, required: true },
            sourceSnapshot: {
              type: new Schema(
                {
                  connectionId: String,
                  databaseName: String,
                  tableName: String,
                  kind: String,
                  timestampValueExpression: String,
                  clicksecExactRead: String,
                },
                { _id: false },
              ),
              required: false,
            },
            searchContext: {
              type: searchContextSchema,
              required: true,
            },
            correlationContext: {
              type: correlationContextSchema,
              required: false,
            },
            addedAt: { type: Date, required: true },
            addedBy: { type: Schema.Types.ObjectId },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false,
    },
  },
  { timestamps: true },
);

// Team-scoped listing sorted by recency.
caseSchema.index({ team: 1, updatedAt: -1 });
// Answers "is this detection execution linked to a case?".
caseSchema.index({ team: 1, 'findings.executionId': 1 });

export default mongoose.model<ICase>('Case', caseSchema);
