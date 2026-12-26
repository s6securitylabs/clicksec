import type { TransformProcessorConfig } from '@/pipelines/presets/normalization';

export const PARSING_PRESETS = [
  'parse/json-v1',
  'parse/auth-json-v1',
  'parse/network-json-v1',
] as const;
export type ParsingPreset = (typeof PARSING_PRESETS)[number];
export const isParsingPreset = (preset: string): preset is ParsingPreset =>
  (PARSING_PRESETS as readonly string[]).includes(preset);

const parsed = 'log.cache["clicksec_parsed"]';
const mapString = (target: string, source: string, eventType: string) =>
  `set(log.attributes["${target}"], ${parsed}["${source}"]) where ${parsed}["event_type"] == "${eventType}" and IsString(${parsed}["${source}"]) and log.attributes["${target}"] == nil`;
export const JSON_PARSE_CACHE_STATEMENTS = [
  'delete_key(log.cache, "clicksec_parsed")',
  `set(${parsed}, ParseJSON(log.body)) where IsString(log.body)`,
];
export const JSON_PARSING_STATEMENTS = [
  'set(log.attributes["parser.status"], "unparsed")',
  ...JSON_PARSE_CACHE_STATEMENTS,
  `set(log.attributes["parser.status"], "parsed") where IsMap(${parsed})`,
  // Parsed input cannot forge tenant/provenance, replay or identity metadata.
  `delete_matching_keys(${parsed}, "(?i)^clicksec[.]") where IsMap(${parsed})`,
  `merge_maps(log.attributes, ${parsed}, "insert") where IsMap(${parsed})`,
];
const auth = [
  `set(log.attributes["event.category"], "authentication") where ${parsed}["event_type"] == "authentication" and log.attributes["event.category"] == nil`,
  mapString('user.name', 'user', 'authentication'),
  mapString('source.ip', 'source_ip', 'authentication'),
  mapString('event.action', 'action', 'authentication'),
  mapString('event.outcome', 'outcome', 'authentication'),
];
const network = [
  `set(log.attributes["event.category"], "network") where ${parsed}["event_type"] == "network" and log.attributes["event.category"] == nil`,
  mapString('source.ip', 'source_ip', 'network'),
  mapString('destination.ip', 'destination_ip', 'network'),
  mapString('network.transport', 'transport', 'network'),
  ...['source', 'destination'].map(
    side =>
      `set(log.attributes["${side}.port"], Int(${parsed}["${side}_port"])) where ${parsed}["event_type"] == "network" and (IsInt(${parsed}["${side}_port"]) or IsDouble(${parsed}["${side}_port"])) and Int(${parsed}["${side}_port"]) == ${parsed}["${side}_port"] and ${parsed}["${side}_port"] >= 0 and ${parsed}["${side}_port"] <= 65535 and log.attributes["${side}.port"] == nil`,
  ),
];
const config = (statements: string[]): TransformProcessorConfig => ({
  log_statements: [{ context: 'log', error_mode: 'ignore', statements }],
});
export const PARSING_CONFIGS: Record<ParsingPreset, TransformProcessorConfig> =
  {
    'parse/json-v1': config(JSON_PARSING_STATEMENTS),
    'parse/auth-json-v1': config([...JSON_PARSING_STATEMENTS, ...auth]),
    'parse/network-json-v1': config([...JSON_PARSING_STATEMENTS, ...network]),
  };
