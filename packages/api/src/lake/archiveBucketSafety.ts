import { isMissingLifecycleError } from '@/lake/archiveS3ErrorDocument';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';

export type ArchiveBucketSafety = {
  automaticExpiry: 'none' | 'configured' | 'unavailable';
  versioning: 'enabled' | 'disabled' | 'suspended' | 'unavailable';
};
function versioningState(document: string): ArchiveBucketSafety['versioning'] {
  let body = document.trim();
  if (body.startsWith('<?xml ')) {
    const end = body.indexOf('?>');
    if (end < 0) return 'unavailable';
    body = body.slice(end + 2).trim();
  }
  const end = body.indexOf('>');
  if (end < 0) return 'unavailable';
  const opening = body.slice(0, end + 1).replace(/\s+/g, ' ');
  const roots = [
    '<VersioningConfiguration',
    '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"',
    "<VersioningConfiguration xmlns='http://s3.amazonaws.com/doc/2006-03-01/'",
  ];
  if (roots.some(root => opening === `${root}/>`))
    return body.slice(end + 1).trim() === '' ? 'disabled' : 'unavailable';
  const close = '</VersioningConfiguration>';
  if (!roots.some(root => opening === `${root}>`) || !body.endsWith(close))
    return 'unavailable';
  const content = body.slice(end + 1, -close.length).replace(/\s+/g, '');
  if (content === '') return 'disabled';
  if (content === '<Status>Enabled</Status>') return 'enabled';
  if (content === '<Status>Suspended</Status>') return 'suspended';
  return 'unavailable';
}
async function control(
  configuration: ProductionLakeConfiguration,
  query: string,
) {
  const response = await signedArchiveS3Request(configuration, {
    method: 'GET',
    query: { [query]: '' },
  });
  const body = await response.text();
  if (Buffer.byteLength(body) > 65536 || /<!DOCTYPE|<!ENTITY/i.test(body))
    throw new Error('Archive control response is unsupported');
  return { status: response.status, body };
}
/** Unsupported control APIs never imply that storage protects held originals. */
export async function inspectArchiveBucketSafety(
  configuration: ProductionLakeConfiguration,
): Promise<ArchiveBucketSafety> {
  const [lifecycle, versioning] = await Promise.allSettled([
    control(configuration, 'lifecycle'),
    control(configuration, 'versioning'),
  ]);
  const expiry =
    lifecycle.status === 'fulfilled' &&
    lifecycle.value.status === 404 &&
    isMissingLifecycleError(lifecycle.value.body)
      ? 'none'
      : lifecycle.status === 'fulfilled' && lifecycle.value.status === 200
        ? 'configured'
        : 'unavailable';
  let versions: ArchiveBucketSafety['versioning'] = 'unavailable';
  if (versioning.status === 'fulfilled' && versioning.value.status === 200) {
    versions = versioningState(versioning.value.body);
  }
  return { automaticExpiry: expiry, versioning: versions };
}
