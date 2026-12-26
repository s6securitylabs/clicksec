// Run actual E2E Mongo consumers against one owned synthetic database.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

assert(process.env.CLICKSEC_TEST_PROJECT?.startsWith('clicksec-test-'));
assert(process.env.COMPOSE_FILE);
const root = path.resolve(__dirname, '../../../..');
const e2e = path.join(root, 'packages/app/tests/e2e');

function load(file, dependencies = {}, expose = '') {
  const sandbox = {
    exports: {},
    __dirname: path.dirname(file),
    process,
    console,
    require: id => dependencies[id] ?? require(id),
  };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  vm.runInNewContext(code + expose, sandbox);
  return sandbox.exports;
}

const helper = load(path.join(e2e, 'utils/db-helpers.ts'));
const setup = load(
  path.join(e2e, 'global-setup-fullstack.ts'),
  {
    '@playwright/test': {},
    './utils/db-helpers': helper,
    './seed-clickhouse': {
      seedClickHouse: () => assert.fail('unexpected ClickHouse call'),
    },
  },
  '\nexports.probe = { clearDatabase, seedAlertWithErrors };',
).probe;

async function waitFor(script) {
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      helper.runMongoshScript(script);
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
}

async function main() {
  await waitFor('quit(db.adminCommand({ping:1}).ok ? 0 : 1);');
  helper.runMongoshScript(
    'rs.initiate({_id:"clicksec-reference-rs",members:[{_id:0,host:"localhost:27017"}]});',
  );
  await waitFor('quit(db.hello().isWritablePrimary ? 0 : 1);');
  const query = script =>
    helper.runMongoshScript("use('hyperdx-e2e');\n" + script);
  query('db.sentinel.insertOne({present:true});');
  setup.clearDatabase();
  assert.match(
    query('print("COUNT=" + db.sentinel.countDocuments({}));'),
    /COUNT=0/,
  );
  const dashboardId = 'a'.repeat(24);
  const alertId = 'b'.repeat(24);
  query(`db.teams.insertOne({name:"Synthetic consumer proof"});
    db.dashboards.insertOne({_id:ObjectId("${dashboardId}"),filters:[{isVariableEnabled:true}]});
    db.alerts.insertOne({_id:ObjectId("${alertId}"),name:"Synthetic alert"});`);
  for (const value of [true, false]) {
    helper.setTeamFlag('isMetricsSeriesTableEnabled', value);
    assert.match(
      query(
        'print("FLAG=" + db.teams.findOne({}).isMetricsSeriesTableEnabled);',
      ),
      new RegExp('FLAG=' + value),
    );
  }

  // Evaluate the actual dashboard test's Mongo argument, without a browser.
  const file = path.join(e2e, 'features/dashboard.spec.ts');
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const argumentsFound = [];
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'runMongoshScript'
    ) {
      argumentsFound.push(node.arguments[0].getText(source));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.equal(argumentsFound.length, 3);
  for (const argument of argumentsFound) {
    const dashboardScript = vm.runInNewContext('(' + argument + ')', {
      dashboardId,
      JSON,
    });
    assert.match(helper.runMongoshScript(dashboardScript), /"modifiedCount":1/);
  }
  assert.match(
    query(
      'print("VARIABLE=" + db.dashboards.findOne({}).filters[0].isVariableEnabled);',
    ),
    /VARIABLE=false/,
  );
  assert.match(
    query('print("PROVISIONED=" + db.dashboards.findOne({}).provisioned);'),
    /PROVISIONED=true/,
  );
  assert.match(
    query(
      'print("TILE=" + db.dashboards.findOne({}).tiles[0].config.configType);',
    ),
    /TILE=promql/,
  );

  // Only the HTTP responses are synthetic; the setup function and Mongo patch
  // are the actual implementation used by global-setup-fullstack.ts.
  const requests = [];
  await setup.seedAlertWithErrors(
    {
      request: {
        post: async url => {
          requests.push(url);
          return {
            ok: () => true,
            json: async () =>
              url.endsWith('/saved-search')
                ? { _id: 'c'.repeat(24) }
                : { data: { _id: alertId, name: 'Synthetic alert' } },
          };
        },
      },
    },
    'http://synthetic.invalid',
    [{ _id: 'd'.repeat(24), kind: 'log' }],
  );
  assert.equal(requests.length, 3);
  assert.match(
    query('print("ERROR=" + db.alerts.findOne({}).executionErrors[0].type);'),
    /ERROR=QUERY_ERROR/,
  );
  fs.writeFileSync(
    path.join(process.env.CLICKSEC_TEST_RUN_DIR, 'consumer.json'),
    JSON.stringify(
      {
        project: process.env.CLICKSEC_TEST_PROJECT,
        consumers: [
          'clearDatabase',
          'setTeamFlag(true/false)',
          'three dashboard Mongo arguments',
          'seedAlertWithErrors',
        ],
        assertionsPassed: true,
      },
      null,
      2,
    ),
  );
  if (process.argv[2] === 'failure') process.exitCode = 23;
  if (process.argv[2] === 'interrupt') setInterval(() => {}, 1000);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
