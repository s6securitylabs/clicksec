/** Collector confmap expands ${provider:...} and collapses $$ after expansion.
 * Doubling each literal dollar preserves credentials and prevents their content
 * from becoming a provider reference. Keep authored env references separate. */
export const collectorLiteral = (value: string) =>
  value.replaceAll('$', () => '$$');
