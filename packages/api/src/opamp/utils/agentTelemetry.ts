import {
  type AgentAttribute,
  type ComponentInventory,
} from '@/opamp/models/agent';

const MAX_COMPONENTS_PER_CATEGORY = 256;
const MAX_COMPONENT_NAME_LENGTH = 128;
const COMPONENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_/-]*$/;

type AvailableComponents = {
  components?: Record<
    string,
    { subComponentMap?: Record<string, unknown> } | undefined
  >;
  hash?: Buffer | Uint8Array | number[];
};

export type SanitizedAvailableComponents =
  | { status: 'ok'; inventory: ComponentInventory }
  | { status: 'oversized_report'; hash?: string };

export const availableComponentsHash = (
  report: AvailableComponents | null | undefined,
): string | undefined => {
  if (report?.hash == null) return undefined;
  const hash = Buffer.from(report.hash).toString('hex');
  return hash.length > 0 && hash.length <= 128 ? hash : undefined;
};

const sanitizeComponentNames = (
  subComponentMap: Record<string, unknown> | undefined,
): string[] | undefined => {
  const names = Object.keys(subComponentMap ?? {});
  if (
    names.length > MAX_COMPONENTS_PER_CATEGORY ||
    names.some(
      name =>
        name.length === 0 ||
        name.length > MAX_COMPONENT_NAME_LENGTH ||
        !COMPONENT_NAME_PATTERN.test(name),
    )
  ) {
    return undefined;
  }
  return names.sort();
};

/**
 * Convert the HS-A-observed five-map payload to a deterministic bounded
 * inventory. Reject the entire report when any category exceeds its cap or a
 * name falls outside the persistence contract; truncating would turn an
 * uncertain inventory into false capability evidence.
 */
export const sanitizeAvailableComponents = (
  report: AvailableComponents,
  reportedAt = new Date(),
): SanitizedAvailableComponents => {
  const hash = availableComponentsHash(report);
  const receivers = sanitizeComponentNames(
    report.components?.receivers?.subComponentMap,
  );
  const processors = sanitizeComponentNames(
    report.components?.processors?.subComponentMap,
  );
  const exporters = sanitizeComponentNames(
    report.components?.exporters?.subComponentMap,
  );
  const extensions = sanitizeComponentNames(
    report.components?.extensions?.subComponentMap,
  );
  const connectors = sanitizeComponentNames(
    report.components?.connectors?.subComponentMap,
  );
  if (
    receivers == null ||
    processors == null ||
    exporters == null ||
    extensions == null ||
    connectors == null
  ) {
    return { status: 'oversized_report', ...(hash ? { hash } : {}) };
  }

  if (!hash) return { status: 'oversized_report' };
  return {
    status: 'ok',
    inventory: {
      receivers,
      processors,
      exporters,
      extensions,
      connectors,
      hash,
      reportedAt,
    },
  };
};

// AgentCapabilities bit flags from opamp.proto (the AgentCapabilities enum).
// Only the bits we surface on telemetry are named; unknown/future bits are
// ignored rather than rendered as opaque numbers.
const AGENT_CAPABILITY_FLAGS: ReadonlyArray<readonly [number, string]> = [
  [0x00000001, 'ReportsStatus'],
  [0x00000002, 'AcceptsRemoteConfig'],
  [0x00000004, 'ReportsEffectiveConfig'],
  [0x00000008, 'AcceptsPackages'],
  [0x00000010, 'ReportsPackageStatuses'],
  [0x00000020, 'ReportsOwnTraces'],
  [0x00000040, 'ReportsOwnMetrics'],
  [0x00000080, 'ReportsOwnLogs'],
  [0x00000100, 'AcceptsOpAMPConnectionSettings'],
  [0x00000200, 'AcceptsOtherConnectionSettings'],
  [0x00000400, 'AcceptsRestartCommand'],
  [0x00000800, 'ReportsHealth'],
  [0x00001000, 'ReportsRemoteConfig'],
  [0x00002000, 'ReportsHeartbeat'],
  [0x00004000, 'ReportsAvailableComponents'],
];

/**
 * Coerce a protobuf numeric field to a plain JS number. 64-bit fields (uint64 /
 * fixed64) decode to long.js `Long` objects when the `long` package is present
 * (it is), so a bare `typeof === 'number'` check silently misses them. Returns
 * undefined for absent or non-finite values.
 */
export function toSafeNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (
    value != null &&
    typeof (value as { toNumber?: unknown }).toNumber === 'function'
  ) {
    const n = (value as { toNumber: () => number }).toNumber();
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Decode an AgentCapabilities bitmask into the list of enabled flag names, for
 * use as a human-readable, low-effort span attribute (e.g.
 * "ReportsStatus,AcceptsRemoteConfig,ReportsHealth").
 */
export function decodeAgentCapabilities(capabilities: unknown): string[] {
  const bits = toSafeNumber(capabilities);
  if (bits == null) {
    return [];
  }
  return AGENT_CAPABILITY_FLAGS.filter(([bit]) => (bits & bit) !== 0).map(
    ([, name]) => name,
  );
}

// RemoteConfigStatuses enum from opamp.proto. protobufjs decodes enum fields to
// their raw numeric wire value, so map back to a fixed set of names. This is an
// allowlist on purpose: the status is agent-supplied on an unauthenticated
// endpoint and used as a metric label, so anything outside the known values is
// bucketed to 'unknown' to keep time-series cardinality bounded.
const REMOTE_CONFIG_STATUS_NAMES: Record<number, string> = {
  0: 'UNSET',
  1: 'APPLIED',
  2: 'APPLYING',
  3: 'FAILED',
};

/**
 * Map a decoded RemoteConfigStatuses value (numeric or already a string) to its
 * bounded name. Returns undefined when no status was reported; unknown values
 * bucket to 'unknown' so the result is always safe as a metric dimension.
 */
export function remoteConfigStatusName(status: unknown): string | undefined {
  if (status == null) {
    return undefined;
  }
  if (typeof status === 'string') {
    // Accept a known name as-is; bucket anything else.
    return Object.values(REMOTE_CONFIG_STATUS_NAMES).includes(status)
      ? status
      : 'unknown';
  }
  const n = toSafeNumber(status);
  if (n == null) {
    return 'unknown';
  }
  return REMOTE_CONFIG_STATUS_NAMES[n] ?? 'unknown';
}

/**
 * Cap an agent-supplied string before it becomes a span attribute. Agent input
 * is bounded only by the request body limit (~10MB), so unbounded strings would
 * amplify trace ingestion/export cost on an unauthenticated endpoint.
 */
export function truncateAttr(value: string, max = 512): string {
  if (value.length <= max) return value;
  if (max <= 0) return '';
  return `${value.slice(0, max - 1)}…`;
}

/**
 * Extract a scalar value for `key` from an OpAMP AgentDescription attribute
 * list (OTel-style key/value pairs). Returns undefined if the key is absent.
 */
export function getAgentAttribute(
  attributes: AgentAttribute[] | undefined,
  key: string,
): string | number | boolean | undefined {
  const attr = attributes?.find(a => a.key === key);
  if (!attr) {
    return undefined;
  }
  const { value } = attr;
  if (value.stringValue != null) return value.stringValue;
  if (value.intValue != null) return value.intValue;
  if (value.doubleValue != null) return value.doubleValue;
  if (value.boolValue != null) return value.boolValue;
  return undefined;
}

const MAX_AGENT_LABELS = 32;
const AGENT_LABEL_PREFIX = 'clicksec.label.';

/**
 * Extract the bounded string label set accepted during enrollment. Labels are
 * agent-controlled, so both count and size are capped before persistence.
 */
export function sanitizeAgentLabels(
  attributes: AgentAttribute[] | undefined,
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const attribute of attributes ?? []) {
    if (Object.keys(labels).length >= MAX_AGENT_LABELS) break;
    if (!attribute.key.startsWith(AGENT_LABEL_PREFIX)) continue;
    const value = attribute.value.stringValue;
    if (
      !Object.prototype.hasOwnProperty.call(attribute.value, 'stringValue') ||
      typeof value !== 'string'
    ) {
      continue;
    }
    const key = truncateAttr(
      attribute.key.slice(AGENT_LABEL_PREFIX.length),
      128,
    );
    if (!key) continue;
    labels[key] = truncateAttr(value);
  }
  return labels;
}
