/** Parse only the browser client's SQL and bound-value multipart contract.
 * Re-encode accepted fields so the SQL gate and ClickHouse receive the same
 * interpretation. Settings, identities, files and ambiguous fields fail closed.
 */
export async function normalizeClickHouseMultipart(
  body: unknown,
  contentType: string,
  parameters: URLSearchParams,
): Promise<{ sql: string; body: Buffer; contentType: string }> {
  if (!Buffer.isBuffer(body) || parameters.has('query'))
    throw new Error('Ambiguous query');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  const fields = await new Response(text, {
    headers: { 'Content-Type': contentType },
  }).formData();
  const accepted = new FormData();
  const seen = new Set<string>();
  let sql: string | undefined;
  for (const [name, value] of fields) {
    if (
      typeof value !== 'string' ||
      seen.has(name) ||
      (name !== 'query' && !/^param_[A-Za-z_][A-Za-z0-9_]*$/.test(name)) ||
      parameters.has(name)
    )
      throw new Error('Unsupported or ambiguous query field');
    seen.add(name);
    if (name === 'query') sql = value;
    accepted.append(name, value);
  }
  if (!sql?.trim()) throw new Error('Missing query');
  const normalized = new Request('http://localhost', {
    method: 'POST',
    body: accepted,
  });
  return {
    sql,
    body: Buffer.from(await normalized.arrayBuffer()),
    contentType: normalized.headers.get('content-type')!,
  };
}
