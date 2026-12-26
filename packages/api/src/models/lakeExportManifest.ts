import mongoose, { Schema } from 'mongoose';

import type {
  ArchiveSignal,
  ArchiveTable,
  NativeArchiveColumn,
} from '@/lake/archiveSignals';

export type LakeExportManifestAuthority = Readonly<{
  version: 'clicksec-parquet-manifest-v1' | 'clicksec-parquet-manifest-v2';
  manifestId: string;
  manifestHash: string;
  teamId: string;
  pipelineId: string;
  identityVersion:
    | 'clicksec.event-id.v1'
    | 'clicksec.transport-id.v0'
    | 'clicksec.archive-point.v1';
  identityHash: string;
  schemaHash: string;
  rowCount: number;
  totalBytes: number;
  writeClosed: true;
  signal?: ArchiveSignal;
  table?: ArchiveTable;
  contentHash?: string;
  nativeSchema?: ReadonlyArray<NativeArchiveColumn>;
  sourceRange?: { start: string; end: string };
  objects: ReadonlyArray<{
    key: string;
    checksum: string;
    bytes: number;
    versionId?: string;
    etag?: string;
  }>;
}>;

const LakeExportManifestSchema = new Schema(
  {
    version: { type: String, required: true, immutable: true },
    manifestId: { type: String, required: true, immutable: true },
    manifestHash: { type: String, required: true, immutable: true },
    team: {
      type: Schema.Types.ObjectId,
      required: true,
      immutable: true,
      index: true,
    },
    pipeline: {
      type: Schema.Types.ObjectId,
      required: true,
      immutable: true,
      index: true,
    },
    identityVersion: { type: String, required: true, immutable: true },
    identityHash: { type: String, required: true, immutable: true },
    schemaHash: { type: String, required: true, immutable: true },
    rowCount: { type: Number, required: true, immutable: true },
    totalBytes: { type: Number, required: true, immutable: true },
    writeClosed: { type: Boolean, required: true, immutable: true },
    signal: {
      type: String,
      enum: ['logs', 'traces', 'metrics'],
      immutable: true,
    },
    table: { type: String, immutable: true },
    contentHash: { type: String, immutable: true },
    nativeSchema: {
      type: [
        new Schema(
          {
            name: { type: String, required: true },
            type: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      immutable: true,
      default: undefined,
    },
    sourceRange: { type: Schema.Types.Mixed, immutable: true },
    objects: {
      type: [
        new Schema(
          {
            key: { type: String, required: true, immutable: true },
            checksum: { type: String, required: true, immutable: true },
            bytes: { type: Number, required: true, immutable: true },
            versionId: { type: String, immutable: true },
            etag: { type: String, immutable: true },
          },
          { _id: false },
        ),
      ],
      required: true,
      immutable: true,
    },
  },
  { timestamps: true },
);

LakeExportManifestSchema.index(
  { team: 1, pipeline: 1, manifestId: 1 },
  { unique: true },
);

export const LakeExportManifestModel = mongoose.model(
  'LakeExportManifest',
  LakeExportManifestSchema,
);
