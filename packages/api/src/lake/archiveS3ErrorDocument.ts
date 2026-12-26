/** Only the bounded, flat S3 Error vocabulary is admitted; other XML fails closed. */
export function hasArchiveS3ErrorCode(
  document: string,
  expected: readonly string[],
) {
  if (Buffer.byteLength(document) > 65536) return false;
  let body = document.trim();
  if (body.startsWith('<?xml')) {
    const declarationEnd = body.indexOf('?>');
    const declaration = body.slice(0, declarationEnd + 2);
    if (
      ![
        '<?xml version="1.0"?>',
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<?xml version="1.0" encoding="utf-8"?>',
      ].includes(declaration)
    )
      return false;
    body = body.slice(declarationEnd + 2).trim();
  }
  const openingEnd = body.indexOf('>');
  const opening = body.slice(0, openingEnd + 1);
  if (
    ![
      '<Error>',
      '<Error xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
      "<Error xmlns='http://s3.amazonaws.com/doc/2006-03-01/'>",
    ].includes(opening) ||
    !body.endsWith('</Error>')
  )
    return false;
  let remaining = body.slice(openingEnd + 1, -'</Error>'.length).trim();
  const allowed = new Set([
    'Code',
    'Message',
    'BucketName',
    'Resource',
    'RequestId',
    'HostId',
    'Key',
    'VersionId',
  ]);
  const observed = new Map<string, string>();
  while (remaining.length > 0) {
    const end = remaining.indexOf('>');
    if (!remaining.startsWith('<') || end < 0) return false;
    const field = remaining.slice(1, end);
    if (!allowed.has(field) || observed.has(field)) return false;
    const close = `</${field}>`;
    const closeAt = remaining.indexOf(close, end + 1);
    if (closeAt < 0) return false;
    const value = remaining.slice(end + 1, closeAt);
    if (
      value.includes('<') ||
      value.includes('>') ||
      value
        .replace(
          /&(?:amp|lt|gt|apos|quot|#[0-9]{1,7}|#x[0-9a-fA-F]{1,6});/g,
          '',
        )
        .includes('&')
    )
      return false;
    observed.set(field, value);
    remaining = remaining.slice(closeAt + close.length).trim();
  }
  return expected.includes(observed.get('Code')?.trim() ?? '');
}

export function isMissingLifecycleError(document: string) {
  return hasArchiveS3ErrorCode(document, ['NoSuchLifecycleConfiguration']);
}
