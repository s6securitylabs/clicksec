export { SELECTED_SECURITY_MAPPINGS } from './securityMappings';

/**
 * What each pipeline source kind has actually been shown to do at runtime,
 * shared by the authoring UI and the published support matrix
 * (docs/clicksec/source-support-matrix.md, checked by this module's tests).
 *
 * A source is "proven" only when a managed pipeline carrying it has delivered
 * events end to end in an executable smoke test named here. That a Collector
 * component exists, or that its configuration loads, is not support (C04).
 */

export type SourceRuntimeStatus = 'proven' | 'untested' | 'unsupported';

export type SourceRuntimeSupport = Readonly<{
  status: SourceRuntimeStatus;
  /** What has run, where, and what has not. */
  summary: string;
  /** The executable evidence, when a managed pipeline has proven it. */
  evidence: string | null;
}>;

export const SOURCE_RUNTIME_STATUS_LABELS = {
  proven: 'Runtime proven',
  untested: 'Not runtime-tested',
  unsupported: 'Not supported on ClickSec agents',
} as const satisfies Record<SourceRuntimeStatus, string>;

const EDGE_TRANSIT =
  'smoke-tests/reference-deployment/edge-signal-transit.bats';
const SYSLOG_TRACER = 'smoke-tests/reference-deployment/pipeline-syslog.bats';
const SOURCE_ADAPTERS =
  'packages/api/src/pipelines/__tests__/sourceAdapters.live.test.ts';

const untested = (summary: string): SourceRuntimeSupport => ({
  status: 'untested',
  summary,
  evidence: null,
});

export const SOURCE_KIND_RUNTIME_SUPPORT = {
  otlp: {
    status: 'proven',
    summary:
      'Logs, traces and metrics sent to a managed edge pipeline reach the gateway and their own hot-store tables on the reference deployment.',
    evidence: EDGE_TRANSIT,
  },
  syslog: {
    status: 'proven',
    summary:
      'TCP RFC 5424 streams through the reference deployment and product search. All four TCP/UDP and RFC3164/RFC5424 combinations preserve raw UTF-8 fields through a pinned managed edge pipeline to an OTLP destination in the adapter proof.',
    evidence: SYSLOG_TRACER,
  },
  hostmetrics: {
    status: 'proven',
    summary:
      'A managed edge pipeline scrapes the agent host and delivers the metrics through the gateway on the reference deployment. Scrapers other than memory are not individually tested.',
    evidence: EDGE_TRANSIT,
  },
  filelog: {
    status: 'proven',
    summary:
      'A pinned managed edge pipeline tails the exact include, preserves UTF-8 body and file path, and resumes its durable cursor after process restart. This adapter proof uses an OTLP capture destination; full installed-release product acceptance remains required.',
    evidence: SOURCE_ADAPTERS,
  },
  journald: untested(
    'Needs journalctl on the agent. The reference Collector images do not ship it; the separate journald-only Linux agent profile is not a managed pipeline.',
  ),
  kafka: untested(
    'The configuration loads on the pinned Collector, but no managed pipeline has consumed a topic end to end.',
  ),
  webhook: {
    status: 'proven',
    summary:
      'A pinned managed edge pipeline preserves a multiline UTF-8 webhook at the exact configured path and rejects another path. This adapter proof uses an OTLP capture destination; full installed-release product acceptance remains required.',
    evidence: SOURCE_ADAPTERS,
  },
  kubernetes: untested(
    'No Kubernetes runtime or service account exists in any tested ClickSec deployment.',
  ),
  windowseventlog: {
    status: 'unsupported',
    summary:
      'The receiver runs only on Windows, and ClickSec ships Linux amd64 agents only. Windows-origin events need a maintained compatible sender.',
    evidence: null,
  },
} as const satisfies Record<string, SourceRuntimeSupport>;

/** The runtime support of one configured source, down to its variant. */
export const sourceRuntimeSupport = (
  source: Readonly<{ kind: string; protocol?: unknown; format?: unknown }>,
): SourceRuntimeSupport => {
  const known = Object.entries(SOURCE_KIND_RUNTIME_SUPPORT).find(
    ([kind]) => kind === source.kind,
  )?.[1];
  if (known == null) {
    return untested('This source kind has no recorded runtime evidence.');
  }
  if (
    source.kind === 'syslog' &&
    (source.protocol !== 'tcp' || source.format !== 'rfc5424')
  ) {
    return (source.protocol === 'tcp' || source.protocol === 'udp') &&
      (source.format === 'rfc3164' || source.format === 'rfc5424')
      ? { ...SOURCE_KIND_RUNTIME_SUPPORT.syslog, evidence: SOURCE_ADAPTERS }
      : untested(
          'This syslog protocol or format has no recorded runtime evidence.',
        );
  }
  return known;
};
