import mongoose, { Schema } from 'mongoose';

import type { RootRolloverControl } from '@/fleet/rootRolloverReceipt';

export interface RootRolloverOffer extends RootRolloverControl {
  offerHash: string;
  issuedAt: Date;
  expiresAt: Date;
  certificateGeneration: number;
  certificateFingerprint: string;
  issuerGeneration: number;
  settingsDigest: string;
}
export interface RootRolloverMember {
  teamId: string;
  enrollmentId: string;
  instanceUid: string;
  role: 'edge' | 'gateway';
  initialGeneration: number;
  initialFingerprint: string;
  offer?: RootRolloverOffer;
  receipt?: {
    offerHash: string;
    nonce: string;
    receivedAt: Date;
    certificateGeneration: number;
    certificateFingerprint: string;
    issuerGeneration: number;
  };
}
export interface RootRolloverJob {
  _id: string;
  revision: number;
  policyDigest: string;
  endpoint: string;
  stage: 'overlap' | 'converge' | 'retire';
  stageGeneration: number;
  state: 'active' | 'blocked' | 'complete';
  members: RootRolloverMember[];
  deadline: Date;
  receiptMaxAgeMs: number;
  issuerGenerations: { old: number; next: number };
  roots: {
    old: { server: string; client: string };
    next: { server: string; client: string };
  };
  blockedReason?: string;
  createdAt: Date;
  completedAt?: Date;
  audits: {
    teamId: string;
    correlationId: string;
    stageGeneration: number;
    action: 'begin' | 'advance' | 'complete';
  }[];
}
export interface RootRolloverGuard {
  _id: string;
  revision: number;
  operationId?: string;
}

const safePositive = {
  type: Number,
  required: true,
  min: 1,
  max: Number.MAX_SAFE_INTEGER,
};
const hex = { type: String, required: true, match: /^[0-9a-f]{64}$/ };
const offerSchema = new Schema<RootRolloverOffer>(
  {
    version: { type: Number, required: true, enum: [1] },
    operationId: { type: String, required: true },
    stage: {
      type: String,
      required: true,
      enum: ['overlap', 'converge', 'retire'],
    },
    stageGeneration: safePositive,
    policyDigest: hex,
    requestedIssuerGeneration: safePositive,
    nonce: hex,
    offerHash: hex,
    issuedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    certificateGeneration: safePositive,
    certificateFingerprint: { type: String, required: true },
    issuerGeneration: safePositive,
    settingsDigest: hex,
  },
  { _id: false, strict: 'throw' },
);
const memberSchema = new Schema<RootRolloverMember>(
  {
    teamId: { type: String, required: true, match: /^[0-9a-f]{24}$/ },
    enrollmentId: { type: String, required: true, match: /^[0-9a-f]{24}$/ },
    instanceUid: { type: String, required: true, match: /^[0-9a-f]{32}$/ },
    role: { type: String, required: true, enum: ['edge', 'gateway'] },
    initialGeneration: safePositive,
    initialFingerprint: { type: String, required: true },
    offer: { type: offerSchema, default: undefined },
    receipt: {
      type: new Schema<NonNullable<RootRolloverMember['receipt']>>(
        {
          offerHash: hex,
          nonce: hex,
          receivedAt: { type: Date, required: true },
          certificateGeneration: safePositive,
          certificateFingerprint: { type: String, required: true },
          issuerGeneration: safePositive,
        },
        { _id: false, strict: 'throw' },
      ),
      default: undefined,
    },
  },
  { _id: false, strict: 'throw' },
);
const rootSchema = new Schema<{ server: string; client: string }>(
  {
    server: { type: String, required: true },
    client: { type: String, required: true },
  },
  { _id: false, strict: 'throw' },
);
export const RootRolloverModel = mongoose.model<RootRolloverJob>(
  'RootRollover',
  new Schema<RootRolloverJob>(
    {
      _id: { type: String, required: true },
      revision: {
        type: Number,
        required: true,
        min: 0,
        max: Number.MAX_SAFE_INTEGER,
      },
      policyDigest: hex,
      endpoint: { type: String, required: true },
      stage: {
        type: String,
        required: true,
        enum: ['overlap', 'converge', 'retire'],
      },
      stageGeneration: safePositive,
      state: {
        type: String,
        required: true,
        enum: ['active', 'blocked', 'complete'],
      },
      members: { type: [memberSchema], required: true },
      deadline: { type: Date, required: true },
      receiptMaxAgeMs: safePositive,
      issuerGenerations: { old: safePositive, next: safePositive },
      roots: {
        old: { type: rootSchema, required: true },
        next: { type: rootSchema, required: true },
      },
      blockedReason: { type: String, maxlength: 256 },
      createdAt: { type: Date, required: true },
      completedAt: Date,
      audits: {
        type: [
          new Schema<RootRolloverJob['audits'][number]>(
            {
              teamId: { type: String, required: true, match: /^[0-9a-f]{24}$/ },
              correlationId: { type: String, required: true },
              stageGeneration: safePositive,
              action: {
                type: String,
                required: true,
                enum: ['begin', 'advance', 'complete'],
              },
            },
            { _id: false, strict: 'throw' },
          ),
        ],
        required: true,
      },
    },
    { versionKey: false, strict: 'throw' },
  ),
);
export const RootRolloverGuardModel = mongoose.model<RootRolloverGuard>(
  'RootRolloverGuard',
  new Schema<RootRolloverGuard>(
    {
      _id: { type: String, required: true, enum: ['deployment'] },
      revision: {
        type: Number,
        required: true,
        min: 0,
        max: Number.MAX_SAFE_INTEGER,
      },
      operationId: String,
    },
    { versionKey: false, strict: 'throw' },
  ),
);
