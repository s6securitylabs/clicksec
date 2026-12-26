import { signArchiveS3 } from '@/lake/archiveAwsSigner';
import {
  type ArchiveSignal,
  type ArchiveTable,
  type NativeArchiveColumn,
  nativeArchiveStructure,
} from '@/lake/archiveSignals';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';

export function archiveSetting(value: string | undefined) {
  if (value == null || value.length === 0)
    throw new Error('Archive storage configuration is incomplete');
  return value;
}
export function archiveObjectUrl(
  configuration: ProductionLakeConfiguration,
  key: string,
  versionId?: string,
) {
  if (key.split('/').some(part => part === '.' || part === '..' || part === ''))
    throw new Error('Archive object key is invalid');
  const endpoint = new URL(archiveSetting(configuration.storageEndpoint));
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error('Archive storage endpoint is invalid');
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/${archiveSetting(configuration.storageBucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;
  if (versionId != null) {
    if (
      versionId.length === 0 ||
      versionId === 'null' ||
      versionId.length > 1024
    )
      throw new Error('Archive object version is invalid');
    endpoint.searchParams.set('versionId', versionId);
  }
  return endpoint;
}
export async function headArchiveObject(
  configuration: ProductionLakeConfiguration,
  key: string,
  versionId?: string,
) {
  const url = archiveObjectUrl(configuration, key, versionId);
  const signed = signArchiveS3(
    {
      host: url.host,
      path: `${url.pathname}${url.search}`,
      method: 'HEAD',
      service: 's3',
      region: process.env.CLICKSEC_LAKE_STORAGE_REGION ?? 'us-east-1',
      headers: { Host: url.host },
    },
    {
      accessKeyId: archiveSetting(configuration.storageAccessKey),
      secretAccessKey: archiveSetting(configuration.storageSecretKey),
    },
  );
  const response = await fetch(url, {
    method: 'HEAD',
    headers: signed.headers,
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Archive object observation failed');
  const encryption = response.headers.get('x-amz-server-side-encryption');
  const admittedEncryption: 'AES256' | 'aws:kms' | 'unknown' =
    encryption === 'AES256' || encryption === 'aws:kms'
      ? encryption
      : 'unknown';
  return {
    bytes: Number(response.headers.get('content-length')),
    ...(response.headers.get('etag') == null
      ? {}
      : { etag: response.headers.get('etag')! }),
    ...(response.headers.get('x-amz-version-id') == null ||
    response.headers.get('x-amz-version-id') === 'null'
      ? {}
      : { versionId: response.headers.get('x-amz-version-id')! }),
    encryption: admittedEncryption,
    ...(response.headers.get('last-modified') == null
      ? {}
      : { lastModified: response.headers.get('last-modified')! }),
    ...(response.headers.get('date') == null
      ? {}
      : { storageDate: response.headers.get('date')! }),
  };
}

export function archiveObjectParams(
  configuration: ProductionLakeConfiguration,
  key: string,
  versionId?: string,
) {
  return {
    objectUrl: archiveObjectUrl(configuration, key, versionId).toString(),
    storageAccessKey: archiveSetting(configuration.storageAccessKey),
    storageSecretKey: archiveSetting(configuration.storageSecretKey),
  };
}
/** ClickHouse's S3 object-storage layer can discard version queries; HTTP preserves exact pins. */
export function archiveObjectReadSource(
  configuration: ProductionLakeConfiguration,
  key: string,
  versionId: string | undefined,
  format: 'Parquet' | 'RawBLOB',
  structure: string,
) {
  const params = {
    ...archiveObjectParams(configuration, key, versionId),
    archiveFormat: format,
    archiveStructure: structure,
  };
  if (versionId == null)
    return {
      source:
        's3({objectUrl:String},{storageAccessKey:String},{storageSecretKey:String},{archiveFormat:String},{archiveStructure:String})',
      params,
    };
  const url = archiveObjectUrl(configuration, key, versionId);
  const signed = signArchiveS3(
    {
      host: url.host,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      service: 's3',
      region: process.env.CLICKSEC_LAKE_STORAGE_REGION ?? 'us-east-1',
      headers: { Host: url.host },
    },
    {
      accessKeyId: archiveSetting(configuration.storageAccessKey),
      secretAccessKey: archiveSetting(configuration.storageSecretKey),
    },
  );
  return {
    source:
      "url({objectUrl:String},{archiveFormat:String},{archiveStructure:String},headers('Authorization'={objectAuthorization:String},'X-Amz-Date'={objectSignedDate:String},'X-Amz-Content-Sha256'={objectPayloadHash:String}))",
    params: {
      ...params,
      objectAuthorization: String(signed.headers.Authorization),
      objectSignedDate: String(signed.headers['X-Amz-Date']),
      objectPayloadHash: String(signed.headers['X-Amz-Content-Sha256']),
    },
  };
}
export async function readNativeArchiveObject(input: {
  key: string;
  versionId?: string;
  configuration: ProductionLakeConfiguration;
  columns: ReadonlyArray<NativeArchiveColumn> | undefined;
  signal: ArchiveSignal;
  table: ArchiveTable;
  query: (
    sql: string,
    params: Record<string, string | number>,
    maximum: number,
  ) => Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>;
}) {
  if (input.columns == null)
    throw new Error('Native archive column authority is missing');
  const source = archiveObjectReadSource(
    input.configuration,
    input.key,
    input.versionId,
    'Parquet',
    nativeArchiveStructure(input.columns, input.signal, input.table),
  );
  return input.query(
    `SELECT * FROM ${source.source} ORDER BY event_id`,
    source.params,
    10001,
  );
}
