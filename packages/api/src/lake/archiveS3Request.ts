import { signArchiveS3 } from '@/lake/archiveAwsSigner';
import { archiveObjectUrl, archiveSetting } from '@/lake/archiveStorage';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';

/** All control/data calls stay on the configured S3 endpoint and bucket. */
export function signedArchiveS3Request(
  configuration: ProductionLakeConfiguration,
  input: {
    method: 'GET' | 'HEAD' | 'PUT' | 'DELETE';
    key?: string;
    query?: Record<string, string>;
    body?: string;
    headers?: Record<string, string>;
  },
) {
  const url = archiveObjectUrl(configuration, input.key ?? '_control');
  if (input.key == null)
    url.pathname = url.pathname.slice(0, url.pathname.lastIndexOf('/'));
  if (input.query != null)
    url.search = new URLSearchParams(input.query).toString();
  const signed = signArchiveS3(
    {
      host: url.host,
      path: url.pathname + url.search,
      method: input.method,
      service: 's3',
      region: process.env.CLICKSEC_LAKE_STORAGE_REGION ?? 'us-east-1',
      headers: { Host: url.host, ...input.headers },
      ...(input.body == null ? {} : { body: input.body }),
    },
    {
      accessKeyId: archiveSetting(configuration.storageAccessKey),
      secretAccessKey: archiveSetting(configuration.storageSecretKey),
    },
  );
  return fetch(url, {
    method: input.method,
    headers: signed.headers,
    ...(input.body == null ? {} : { body: input.body }),
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
  });
}
