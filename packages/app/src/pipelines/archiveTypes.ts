export type ArchiveExportRequest = {
  signal: 'logs' | 'traces' | 'metrics';
  table: string;
  start: string;
  end: string;
  rowLimit: number;
  byteLimit: number;
};
export type ArchiveManifest = {
  manifestId: string;
  manifestHash: string;
  signal: string;
  table: string;
  rowCount: number;
  totalBytes: number;
  identityVersion: string;
  identityHash: string;
  schemaHash: string;
  sourceRange?: { start: string; end: string };
  createdAt: string;
};
export type ArchiveList = {
  profile: 'small';
  dependency: 'clickhouse-required';
  exportAvailable: boolean;
  restoreAvailable: boolean;
  operatorAllowed: boolean;
  manifests: ArchiveManifest[];
};
export type ArchiveRead = {
  status: string;
  totalRows: number;
  rows: Record<string, unknown>[];
};
