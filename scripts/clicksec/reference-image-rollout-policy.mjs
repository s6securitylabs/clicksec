const SERVICE_ALLOWLIST = new Map([
  [
    'otel-collector',
    {
      service: 'otel-collector',
      imageEnvironment: 'CLICKSEC_REFERENCE_GATEWAY_IMAGE',
    },
  ],
  [
    'otel-collector-edge',
    {
      service: 'otel-collector-edge',
      imageEnvironment: 'CLICKSEC_REFERENCE_EDGE_IMAGE',
    },
  ],
]);
const STOP_STATES = new Set(['failed', 'stale', 'unexpected-instance']);
const POST_CONTACT_STOP_STATES = new Set([
  'wrong-version',
  'version-unreported',
]);

const fail = message => {
  throw new Error(message);
};

export function parseArgs(argv) {
  const command = argv[0];
  if (!['rollout', 'rollback', 'status'].includes(command)) {
    fail('command must be rollout, rollback, or status');
  }
  let fleetVersion;
  let role;
  let apply = false;
  const labels = {};
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--apply') {
      apply = true;
    } else if (argument === '--fleet-version') {
      fleetVersion = Number(argv[++index]);
    } else if (argument === '--role') {
      role = argv[++index];
      if (!['edge', 'gateway'].includes(role)) fail('invalid selector role');
    } else if (argument === '--label') {
      const term = argv[++index] ?? '';
      const separator = term.indexOf('=');
      const key = term.slice(0, separator);
      const value = term.slice(separator + 1);
      if (separator < 1 || key.length > 128 || value.length > 512) {
        fail('invalid selector label');
      }
      if (Object.hasOwn(labels, key)) fail('duplicate selector label');
      labels[key] = value;
      if (Object.keys(labels).length > 16) fail('too many selector labels');
    } else {
      fail(`unknown argument: ${argument ?? ''}`);
    }
  }
  if (!Number.isSafeInteger(fleetVersion) || fleetVersion < 1) {
    fail('fleet version must be a positive integer');
  }
  if (role == null && Object.keys(labels).length === 0) {
    fail('an exact selector role or label is required');
  }
  return {
    command,
    fleetVersion,
    selector: {
      ...(role != null ? { role } : {}),
      ...(Object.keys(labels).length > 0 ? { labels } : {}),
    },
    apply,
  };
}

export function buildReferencePlan(preview, allowedRepositories) {
  const intent = preview?.imageIntent;
  if (!/^sha256:[0-9a-f]{64}$/.test(intent?.digest ?? '')) {
    fail('preview image digest must be an immutable sha256 digest');
  }
  if (!allowedRepositories.has(intent.repository)) {
    fail('preview image repository is not trusted by this reference host');
  }
  if (
    typeof intent.expectedServiceVersion !== 'string' ||
    intent.expectedServiceVersion.length === 0
  ) {
    fail('preview expected service version is missing');
  }
  if (
    preview.truncated === true ||
    preview.targetCount !== 1 ||
    preview.targets?.length !== 1
  ) {
    fail('reference actuator requires exactly one untruncated target');
  }
  const target = preview.targets[0];
  const service = SERVICE_ALLOWLIST.get(target.labels?.['compose-service']);
  if (service == null) fail('target service label is not allowlisted');
  if (
    target.rollout?.rollout === 'failed' ||
    target.rollout?.rollout === 'stale' ||
    target.rollout?.drift === 'unknown'
  ) {
    fail('target is failed, stale, or unknown before actuation');
  }
  return {
    image: `${intent.repository}@${intent.digest}`,
    ...service,
    targets: [{ instanceUid: target.instanceUid, lastSeen: target.lastSeen }],
    expectedServiceVersion: intent.expectedServiceVersion,
    fleetVersion: preview.toVersion,
  };
}

export function evaluateRolloutStatus(status, plan) {
  if (status?.truncated === true || !Array.isArray(status?.agents)) {
    return { outcome: 'stop', reason: 'unknown rollout status' };
  }
  const expected = plan.targets[0];
  if (
    status.agents.length !== 1 ||
    status.agents[0]?.instanceUid !== expected.instanceUid
  ) {
    return { outcome: 'stop', reason: 'unknown target instance' };
  }
  const agent = status.agents[0];
  const observedContact = Date.parse(agent.lastSeen);
  const baselineContact = Date.parse(expected.lastSeen);
  if (!Number.isFinite(observedContact) || !Number.isFinite(baselineContact)) {
    return { outcome: 'stop', reason: 'unknown contact time' };
  }
  const contactAdvanced = observedContact > baselineContact;
  if (STOP_STATES.has(agent.upgrade?.state)) {
    return { outcome: 'stop', reason: agent.upgrade.state };
  }
  if (
    contactAdvanced &&
    POST_CONTACT_STOP_STATES.has(agent.upgrade?.state)
  ) {
    return { outcome: 'stop', reason: agent.upgrade.state };
  }
  if (
    status.aggregate === 'healthy' &&
    agent.upgrade?.upgraded === true &&
    contactAdvanced
  ) {
    return { outcome: 'complete' };
  }
  return { outcome: 'continue' };
}

export const withPostActuationBaseline = (plan, status) => {
  const expected = plan.targets[0];
  const agent = status?.agents?.find(
    candidate => candidate?.instanceUid === expected.instanceUid,
  );
  if (
    status?.truncated === true ||
    status?.agents?.length !== 1 ||
    agent == null ||
    !Number.isFinite(Date.parse(agent.lastSeen))
  ) {
    fail('unknown target contact after actuation');
  }
  return {
    ...plan,
    targets: [{ ...expected, lastSeen: agent.lastSeen }],
  };
};
