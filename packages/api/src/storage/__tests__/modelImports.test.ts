import fs from 'node:fs';
import path from 'node:path';

// The stored models of an area that has moved may be used only in storage/.
// When you move an area, add its models here.
const MOVED_MODELS = [
  'connection',
  'dashboard',
  'enrollmentToken',
  'favorite',
  'notificationChannel',
  'pinnedFilter',
  'pipelineSecret',
  'presetDashboardFilter',
  'privilegedAudit',
  'savedSearch',
  'signInLimit',
  'singleNodeHotStorage',
  'source',
  'team',
  'teamInvite',
  'user',
  'versionHistoryRecord',
  'webhook',
];

// Files that still use one, each with the work that will change it. Take a file
// off when it stops. Never add one, and lower the limit when the list shrinks.
const EXCEPTIONS: Record<string, string[]> = {
  // #86. Those with a * use only the type.
  'controllers/alerts.ts': ['dashboard', 'savedSearch'],
  'controllers/detectionHistory.ts': [
    'dashboard',
    'savedSearch',
    'source',
    'versionHistoryRecord',
  ],
  // Passes the model on to the file above.
  'models/versionHistory.ts': ['versionHistoryRecord'],
  'routers/api/detections.ts': ['savedSearch'],
  'routers/api/iac.ts': ['connection', 'dashboard', 'savedSearch', 'source'],
  'tasks/checkAlerts/correlationRead.ts': ['savedSearch', 'source'], // *
  'tasks/checkAlerts/evaluation/context.ts': ['source'], // *
  'tasks/checkAlerts/notificationChannel.ts': [
    'dashboard',
    'savedSearch',
    'source',
  ], // *
  'tasks/checkAlerts/providers/default.ts': [
    'connection',
    'dashboard',
    'savedSearch',
    'source',
  ],
  'tasks/checkAlerts/providers/index.ts': [
    'connection',
    'dashboard',
    'savedSearch',
    'source',
  ], // *
  'tasks/checkAlerts/savedSearchAliases.ts': ['savedSearch', 'source'], // *
  'tasks/checkAlerts/template.ts': ['dashboard', 'savedSearch', 'source'], // *
  // #72.
  'opamp/controllers/opampController.ts': ['team'],
  'pipelines/deliveryMetrics.ts': ['connection', 'source'],
};
const MOST_EXCEPTIONS = 34;

const src = path.resolve(__dirname, '../..');

const isProduct = (file: string) =>
  file.endsWith('.ts') &&
  file !== 'fixtures.ts' &&
  !file.startsWith('storage/') &&
  !/(^|\/)(__tests__|testSupport)\//.test(file);

const usedModels = (file: string) => {
  const code = fs.readFileSync(path.join(src, file), 'utf8');
  const imported = [
    ...code.matchAll(/['"](?:@\/|(?:\.\.?\/)+)models\/(\w+)['"]/g),
    ...(file.startsWith('models/') ? code.matchAll(/['"]\.\/(\w+)['"]/g) : []),
  ].map(match => match[1]);
  // A model can also be looked up by its name: mongoose.model('User').
  const named = [...code.matchAll(/\.model\(\s*['"](\w+)['"]\s*\)/g)].map(
    ([, name]) => name[0].toLowerCase() + name.slice(1),
  );
  // models/versionHistory.ts passes this model on beside what is not a model.
  const passedOn = /\bVersionHistoryModel\b[^{}]*\} from /.test(code)
    ? ['versionHistoryRecord']
    : [];
  return [...new Set([...imported, ...named, ...passedOn])]
    .filter(model => MOVED_MODELS.includes(model))
    .sort();
};

it('uses the models of a moved area only in storage', () => {
  const found = Object.fromEntries(
    fs
      .readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter(isProduct)
      .map(file => [file, usedModels(file)] as const)
      .filter(([, models]) => models.length > 0),
  );
  // Also fails when a listed file no longer needs to be listed.
  expect(found).toEqual(EXCEPTIONS);
  expect(Object.values(EXCEPTIONS).flat().length).toBeLessThanOrEqual(
    MOST_EXCEPTIONS,
  );
});
