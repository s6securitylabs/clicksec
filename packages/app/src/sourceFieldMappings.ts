import type { SourceFieldMappingRecord } from '@hyperdx/common-utils/dist/sourceFieldMappings';

import { hdxServer } from './api';

export function saveFieldMappings(
  sourceId: string,
  expectedRevision: number,
  mappings: SourceFieldMappingRecord['mappings'],
  expectedBinding: SourceFieldMappingRecord['boundTo'],
) {
  return hdxServer(`sources/${encodeURIComponent(sourceId)}/field-mappings`, {
    method: 'PUT',
    json: { expectedRevision, mappings, expectedBinding },
    retry: 0,
  }).json<SourceFieldMappingRecord>();
}

export function resolveFieldMappings(sourceId: string, index: string) {
  return hdxServer(`sources/${encodeURIComponent(sourceId)}/field-mappings`, {
    searchParams: { index },
    retry: 0,
  }).json<
    SourceFieldMappingRecord & { status: 'resolved'; sourceId: string }
  >();
}

/** Native operational responses contain authored recovery advice, not stack traces. */
export async function sourceWriteError(error: unknown): Promise<string> {
  const response = (error as { response?: Response } | null)?.response;
  if (response && [400, 401, 403, 404, 409, 503].includes(response.status)) {
    try {
      const body = await response.clone().json();
      if (typeof body.message === 'string' && body.message.length <= 1000) {
        return body.message;
      }
    } catch {
      // A proxy can return a non-JSON error. Keep recovery advice local.
    }
  }
  return 'Request failed. Your edits are retained. Reload saved mappings to check the server before retrying.';
}
