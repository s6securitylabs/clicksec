// Which command runs each integration test file.
//
//   make ci-int            every *.int.test.* file that is not listed below
//   make ci-int-fixtures   the files in FIXTURE_SUITES
//
// The Jest configurations read these lists, and
// scripts/ci/__tests__/int-suites.test.mjs asks Jest which files each command
// would run. It fails if a file is run by neither or by both.
const path = require('node:path');

const GOVERNANCE_MONGO = ['CLICKSEC_GOVERNANCE_TEST_MONGO_URI'];
const GOVERNANCE_CLICKHOUSE = [
  'CLICKSEC_GOVERNANCE_CH_TEST_URL',
  'CLICKSEC_GOVERNANCE_CH_TEST_ISOLATED',
];

const needs = (settings, files) =>
  Object.fromEntries(files.map(file => [file, settings]));

/** Files that refuse to run without the settings named beside them. */
const FIXTURE_SUITES = {
  api: {
    ...needs(
      GOVERNANCE_MONGO,
      [
        'archiveExpiryAdmission',
        'archiveExpiryCandidates',
        'archiveExpiryJobStore',
        'archiveExpiryJobs',
        'archiveExpiryLease',
        'archiveExpiryRuntime',
        'archiveExpiryStatus',
        'archiveExpiryWorker',
        'archivePublication',
        'audit',
        'auditBrowser',
        'entryPoints',
        'hotRetentionAdmission',
        'hotRetentionCancellation',
        'hotRetentionCancellationApi',
        'hotRetentionJournal',
        'hotRetentionProgress',
        'hotRetentionWorker',
        'ownerBootstrap',
        'policyApi',
        'policyManagement',
        'roleManagement',
        'storagePolicy',
        'storageReplayAdmission',
      ].map(name => `src/governance/__tests__/${name}.int.test.ts`),
    ),
    ...needs(
      GOVERNANCE_CLICKHOUSE,
      [
        'hotRetentionDrain',
        'hotRetentionPhysical',
        'hotRetentionSql',
        'readOnlySql',
        'storageProtection',
      ].map(name => `src/governance/__tests__/${name}.int.test.ts`),
    ),
    ...needs(
      ['CLICKSEC_CASE_FINDING_TEST_MONGO_URI'],
      ['src/controllers/__tests__/caseFindingCorrelationMongo.int.test.ts'],
    ),
    ...needs(
      ['CLICKSEC_SUPPRESSION_TEST_MONGO_URI'],
      ['src/tasks/checkAlerts/__tests__/suppressionHistoryGroups.int.test.ts'],
    ),
    // Sends real HTTP requests to this machine, which the product refuses unless
    // the address is listed. Both commands keep Node's own fetch for it.
    ...needs(
      [
        'MONGO_URI',
        'CLICKHOUSE_HOST',
        'CLICKSEC_DETECTION_DELIVERY_ISOLATED',
        'WEBHOOK_HOSTNAME_ALLOWLIST',
      ],
      ['src/tasks/checkAlerts/__tests__/executionDelivery.int.test.ts'],
    ),
    ...needs(
      ['CLICKHOUSE_HOST', 'CLICKSEC_DEDUP_LIVE'],
      ['src/clickhouse/__tests__/clicksecDedup.int.test.ts'],
    ),
    ...needs(
      ['CLICKSEC_TENANT_BOUNDARY_URL', 'CLICKSEC_TENANT_PROOF_ISOLATED'],
      ['src/routers/api/__tests__/clickhouseTenantBoundary.int.test.ts'],
    ),
  },
  'common-utils': needs(
    ['CLICKSEC_EXACT_READ_LIVE_URL'],
    [
      'src/clickhouse/__tests__/clicksecExactReadTenant.int.test.ts',
      'src/clickhouse/__tests__/clicksecExactReadVirtual.int.test.ts',
    ],
  ),
};

/**
 * Files that `make ci-int` loads but that skip some or all of their tests,
 * because they need more than the CI databases and a setting that no command
 * here turns on. The command names them before it starts, so nobody mistakes
 * them for passing.
 */
const OPT_IN_SUITES = {
  api: {
    'src/__tests__/credentialSupervisorRotation.int.test.ts':
      'CLICKSEC_SUPERVISOR_RUNTIME_IMAGE and CLICKSEC_SUPERVISOR_RUNTIME_PROJECT: a built collector supervisor image',
    'src/__tests__/fleetBrowser.int.test.ts':
      'CLICKSEC_FLEET_BROWSER_URL: a running app, a browser and a collector supervisor image',
    'src/__tests__/fleetSupervisor.int.test.ts':
      'CLICKSEC_SUPERVISOR_RUNTIME_IMAGE: a built collector supervisor image',
    'src/__tests__/fleetSupervisorFaults.int.test.ts':
      'CLICKSEC_SUPERVISOR_RUNTIME_IMAGE and CLICKSEC_SUPERVISOR_RUNTIME_PROJECT: a built collector supervisor image',
    'src/__tests__/pipelineDelivery.int.test.ts':
      'CLICKSEC_PIPELINE_DELIVERY_LIVE=1: a built collector',
    'src/__tests__/pipelineDeliverySnapshot.live.int.test.ts':
      'CLICKSEC_PIPELINE_DELIVERY_LIVE=1: a built collector',
    'src/__tests__/pipelineThreeSink.live.int.test.ts':
      'CLICKSEC_PIPELINE_DELIVERY_LIVE=1: a built collector',
    'src/__tests__/supervisorImageTransition.int.test.ts':
      'CLICKSEC_SUPERVISOR_RUNTIME_IMAGE and CLICKSEC_SUPERVISOR_UPGRADE_IMAGE: two built supervisor images; CLICKSEC_SUPERVISOR_RUNTIME_VERSION if the first has an older Collector',
    'src/governance/__tests__/archiveExpiryPhysical.int.test.ts':
      'CLICKSEC_ARCHIVE_LIVE=true: a RustFS storage server',
    'src/lifecycle/__tests__/productionReplayKafka.int.test.ts':
      'CLICKSEC_REPLAY_KAFKA_LIVE=1: a Kafka server',
    'src/opamp/__tests__/managedWriterAllSignalsCollector.int.test.ts':
      'CLICKSEC_MANAGED_WRITER_COLLECTOR=1: the CI collector image',
    'src/opamp/__tests__/managedWriterCollector.int.test.ts':
      'CLICKSEC_MANAGED_WRITER_COLLECTOR=1: the CI collector image',
    'src/opamp/__tests__/managedWriterQueueRotation.int.test.ts':
      'CLICKSEC_MANAGED_WRITER_COLLECTOR=1: the CI collector image',
    'src/opamp/__tests__/pipelineDeliveryPhysical.int.test.ts':
      'CLICKSEC_PHYSICAL_COLLECTOR_BINARY: a built collector binary',
    'src/routers/api/__tests__/pipelineLifecycleE3.int.test.ts':
      'CLICKSEC_PHASE8_E3_INTEGRATED=1: the CI collector image',
  },
  'common-utils': {},
};

const inSourceFolder = file => `<rootDir>/${path.posix.relative('src', file)}`;
const fixtureFiles = name => Object.keys(FIXTURE_SUITES[name]);

module.exports = {
  FIXTURE_SUITES,
  OPT_IN_SUITES,
  /** Jest `testMatch` for the fixture command. Jest's rootDir is src/. */
  fixtureTestMatch: name => fixtureFiles(name).map(inSourceFolder),
  /** Jest `testPathIgnorePatterns` that leave those files out of `ci:int`. */
  fixtureIgnorePatterns: name =>
    fixtureFiles(name).map(
      file => `${inSourceFolder(file).replaceAll('.', '\\.')}$`,
    ),
};

if (require.main === module) {
  console.log(
    'These suites need more than the CI databases, and skip tests unless you set:',
  );
  for (const [name, suites] of Object.entries(OPT_IN_SUITES))
    for (const [file, need] of Object.entries(suites))
      console.log(`  packages/${name}/${file}\n    ${need}`);
  console.log(
    'Suites that need a named scratch database run with `make ci-int-fixtures`.',
  );
}
