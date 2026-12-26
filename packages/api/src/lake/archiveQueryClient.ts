type ArchiveQuery = (input: {
  query: string;
  query_params: Record<string, string | number>;
  format: 'JSONEachRow';
}) => Promise<{ json(): Promise<unknown> }>;

export async function readBoundedArchiveRows(
  queryClient: ArchiveQuery,
  query: string,
  params: Record<string, string | number>,
  maximumRows: number,
) {
  const result = await queryClient({
    query: `${query} SETTINGS readonly=2,max_result_rows=${maximumRows},result_overflow_mode='throw',max_result_bytes=67108864,max_execution_time=20,max_memory_usage=268435456,max_threads=2,output_format_json_quote_64bit_integers=1,output_format_json_quote_64bit_floats=1`,
    query_params: params,
    format: 'JSONEachRow',
  });
  const rows: unknown = await result.json();
  if (
    !Array.isArray(rows) ||
    rows.some(row => row == null || typeof row !== 'object') ||
    rows.length > maximumRows
  )
    throw new Error('Archive query exceeded its bound');
  return rows as ReadonlyArray<Readonly<Record<string, unknown>>>;
}

export async function readArchiveTableMetadata(
  query: (
    sql: string,
    params: Record<string, string | number>,
    maximum: number,
  ) => Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>,
  database: string,
  table: string,
) {
  return (
    await query(
      'SELECT toString(uuid) AS uuid,create_table_query AS creation,comment FROM system.tables WHERE database={database:String} AND name={table:String}',
      { database, table },
      1,
    )
  )[0];
}
