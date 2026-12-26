import type { TransformProcessorConfig } from '@/pipelines/presets/normalization';
import { JSON_PARSING_STATEMENTS } from '@/pipelines/presets/parsing';

/** Semantic mappings pinned to OCSF 1.8.0. A transport cannot pick a class.
 * Inputs are named JSON fixtures, not user-supplied OTTL or schema fragments.
 * The complete OCSF object is additive at attributes.ocsf; raw body survives.
 */
export const OCSF_PRESET_CATALOG = {
  'ocsf/auth-json-v1': {
    schemaVersion: '1.8.0',
    classUid: 3002,
    categoryUid: 3,
    requiredInput: [
      'event_type',
      'action',
      'user',
      'destination_ip',
      'product_name',
      'product_vendor',
    ],
    activities: { logon: 1, logoff: 2 },
    schema:
      'https://github.com/ocsf/ocsf-schema/blob/1.8.0/events/iam/authentication.json',
  },
  'ocsf/network-json-v1': {
    schemaVersion: '1.8.0',
    classUid: 4001,
    categoryUid: 4,
    requiredInput: [
      'event_type',
      'action',
      'source_ip',
      'destination_ip',
      'product_name',
      'product_vendor',
    ],
    activities: {
      open: 1,
      close: 2,
      reset: 3,
      fail: 4,
      refuse: 5,
      traffic: 6,
      listen: 7,
    },
    schema:
      'https://github.com/ocsf/ocsf-schema/blob/1.8.0/events/network/network_activity.json',
  },
} as const;
export type OcsfPreset = keyof typeof OCSF_PRESET_CATALOG;
export const isOcsfPreset = (preset: string): preset is OcsfPreset =>
  Object.hasOwn(OCSF_PRESET_CATALOG, preset);

const parsed = 'log.cache["clicksec_parsed"]';
const output = 'log.cache["clicksec_ocsf"]';
const stringInput = (key: string) =>
  `IsString(${parsed}["${key}"]) and Len(${parsed}["${key}"]) > 0 and Len(${parsed}["${key}"]) <= 256`;
const ipInput = (key: string) =>
  `IsString(${parsed}["${key}"]) and IsInCIDR(${parsed}["${key}"], ["0.0.0.0/0", "::/0"])`;
const validOutput = `${output} != nil`;
const setOutput = (key: string, value: string) =>
  `set(${output}["${key}"], ${value}) where ${validOutput}`;

const render = (preset: OcsfPreset): TransformProcessorConfig => {
  const catalog =
    preset === 'ocsf/auth-json-v1'
      ? OCSF_PRESET_CATALOG['ocsf/auth-json-v1']
      : OCSF_PRESET_CATALOG['ocsf/network-json-v1'];
  const auth = catalog.classUid === 3002;
  const activities = Object.entries(catalog.activities);
  const guard = [
    `IsMap(${parsed})`,
    'log.attributes["ocsf"] == nil',
    `${parsed}["event_type"] == "${auth ? 'authentication' : 'network'}"`,
    `(${activities.map(([action]) => `${parsed}["action"] == "${action}"`).join(' or ')})`,
    stringInput('product_name'),
    stringInput('product_vendor'),
    ...(auth ? [stringInput('user')] : [ipInput('source_ip')]),
    ipInput('destination_ip'),
    'UnixMilli(log.time) > 0',
  ].join(' and ');
  const subject = auth
    ? `"user": {"name": ${parsed}["user"]}`
    : `"src_endpoint": {"ip": ${parsed}["source_ip"]}`;
  const statements = [
    'delete_key(log.cache, "clicksec_ocsf")',
    ...JSON_PARSING_STATEMENTS,
    'set(log.attributes["ocsf.mapping_status"], "unclassified")',
    'set(log.attributes["ocsf.mapping_status"], "preserved") where log.attributes["ocsf"] != nil',
    `set(${output}, {"category_uid": ${catalog.categoryUid}, "class_uid": ${catalog.classUid}, "activity_id": 0, "severity_id": 0, "time": UnixMilli(log.time), "type_uid": 0, "metadata": {"version": "1.8.0", "product": {"name": ${parsed}["product_name"], "vendor_name": ${parsed}["product_vendor"]}}, ${subject}, "dst_endpoint": {"ip": ${parsed}["destination_ip"]}}) where ${guard}`,
    ...activities.flatMap(([action, id]) => [
      `${setOutput('activity_id', String(id))} and ${parsed}["action"] == "${action}"`,
      `${setOutput('type_uid', String(catalog.classUid * 100 + id))} and ${parsed}["action"] == "${action}"`,
    ]),
    ...['informational', 'low', 'medium', 'high', 'critical', 'fatal'].map(
      (severity, index) =>
        `${setOutput('severity_id', String(index + 1))} and ${parsed}["severity"] == "${severity}"`,
    ),
    ...['success', 'failure'].map(
      (outcome, index) =>
        `${setOutput('status_id', String(index + 1))} and ${parsed}["outcome"] == "${outcome}"`,
    ),
    `set(${output}["metadata"]["original_event_uid"], log.attributes["clicksec.event_id"]) where ${validOutput} and IsString(log.attributes["clicksec.event_id"])`,
    ...['source', 'destination'].flatMap(side => {
      const endpoint = side === 'source' ? 'src_endpoint' : 'dst_endpoint';
      if (auth && side === 'source') return [];
      const value = `${parsed}["${side}_port"]`;
      return [
        `set(${output}["${endpoint}"]["port"], Int(${value})) where ${validOutput} and (IsInt(${value}) or IsDouble(${value})) and Int(${value}) == ${value} and ${value} >= 0 and ${value} <= 65535`,
      ];
    }),
    `set(log.attributes["ocsf"], ${output}) where ${validOutput}`,
    `set(log.attributes["ocsf.mapping_status"], "classified") where ${validOutput}`,
  ];
  return {
    log_statements: [{ context: 'log', error_mode: 'ignore', statements }],
  };
};
export const OCSF_CONFIGS: Record<OcsfPreset, TransformProcessorConfig> = {
  'ocsf/auth-json-v1': render('ocsf/auth-json-v1'),
  'ocsf/network-json-v1': render('ocsf/network-json-v1'),
};
