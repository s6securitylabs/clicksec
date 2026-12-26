import { BaseError, StatusCode } from '@/utils/errors';

/** Table functions of ClickHouse that only make rows or read its own tables.
 * readOnlySql.int.test.ts fails when ClickHouse has one that is in neither list. */
export const OWN_TABLE_FUNCTIONS = [
  'dictionary',
  'format',
  'fuzzJSON',
  'generateRandom',
  'generateSeries',
  'generate_series',
  'input',
  'loop',
  'merge',
  'mergeTreeAnalyzeIndexes',
  'mergeTreeAnalyzeIndexesUUID',
  'mergeTreeCodecBlockCounts',
  'mergeTreeIndex',
  'mergeTreeProjection',
  'mergeTreeTextIndex',
  'null',
  'numbers',
  'numbers_mt',
  'primes',
  'prometheusQuery',
  'prometheusQueryRange',
  'SQLStandardValues',
  'timeSeriesData',
  'timeSeriesMetrics',
  'timeSeriesSamples',
  'timeSeriesSelector',
  'timeSeriesTags',
  'values',
  'view',
  'viewIfPermitted',
  'zeros',
  'zeros_mt',
];

// Whole families, so that new members such as icebergSomething are refused too.
const OUTSIDE = [
  /^.*cluster$/,
  /^(?:cluster|delta|hudi|iceberg|paimon|hdfs|azure|s3|url|file|remote)/,
  /^ai(?:classify|embed|extract|generate|translate)/,
  /^(?:arrowflight|bigquery|catboostevaluate|cosn|gcs|oss|fuzzquery|hive)$/,
  /^(?:jdbc|odbc|mongodb|mysql|postgresql|redis|sqlite|ytsaurus)$/,
  // These run a program, or a text that this check would not see.
  /^(?:executable|eval|viewexplain)$/,
];

// Ordinary functions that only have a similar name.
const HARMLESS =
  /^(?:deltasum.*|url(?:hash|hierarchy|pathhierarchy)|filesystem(?:available|capacity|unreserved)|iceberg(?:bucket|hash|truncate))$/;

export class OutsideDataError extends BaseError {
  constructor() {
    const message =
      'This query uses a function or setting that can read outside the tables of ClickSec. That is not allowed.';
    super(message, StatusCode.FORBIDDEN, true, message);
    // BaseError sets its own prototype, which would hide this class.
    Object.setPrototypeOf(this, OutsideDataError.prototype);
  }
}

/** Refuse a function that reads other servers, files or web addresses. */
export function assertOwnData(functionName: string) {
  const name = functionName.toLowerCase();
  if (
    /[\\{]/.test(name) ||
    (!HARMLESS.test(name) && OUTSIDE.some(family => family.test(name)))
  )
    throw new OutsideDataError();
}

// Settings of ClickHouse 26.5 and 26.8 whose text is SQL, a file or an address.
const OUTSIDE_SETTING =
  /^(?:additional_result_filter|additional_table_filters|ai_function_.*credentials|format_avro_schema_registry_url|format_schema(?:_source)?|format_template_(?:row|resultset)|implicit_table_at_top_level|input_format_record_errors_file_path|output_format_schema|parallel_replicas_custom_key|polyglot_dialect|rename_files_after_processing|s3_base|url_base)$/;
// These too, but they are also ordinary names for a column. A profile brings
// settings of its own, which could lift our limits.
const OUTSIDE_SETTING_ONLY = /^(?:dialect|filter|order|profile|select|sort)$/;

/** Refuse a setting that hides SQL, a file or an address in a text. A name that
 * is not surely a setting may still be filter, for example. */
export function assertOwnSetting(name: string, isSetting = true) {
  const lower = name.toLowerCase();
  if (
    OUTSIDE_SETTING.test(lower) ||
    (isSetting && (OUTSIDE_SETTING_ONLY.test(lower) || lower.includes('\\')))
  )
    throw new OutsideDataError();
}

/** Our own look-up of a distributed table. It asks only the servers that the
 * configuration of ClickHouse names, and only for these two lists. */
export const isClusterMetadata = (functionName: string, rest: string) =>
  functionName === 'cluster' &&
  /^\(\s*(?:\{\w+:\s*String\}|'[\w.-]+')\s*,\s*system\.(?:tables|data_skipping_indices)\s*\)/.test(
    rest,
  );
