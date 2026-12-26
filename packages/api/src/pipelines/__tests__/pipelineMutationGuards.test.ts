import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Lists the production TypeScript files under src, skipping test directories
// (and testSupport when asked). Walking the tree in Node keeps this structural
// check independent of external search tools on the host.
const productionSources = (skip: ReadonlySet<string>, dir = 'src'): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return skip.has(entry.name) ? [] : productionSources(skip, path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });

// Returns `path:line:text` for every line matching the pattern.
const matchingLines = (pattern: RegExp, skip: ReadonlySet<string>) =>
  productionSources(skip).flatMap(path =>
    readFileSync(path, 'utf8')
      .split('\n')
      .flatMap((text, index) =>
        pattern.test(text) ? [`${path}:${index + 1}:${text}`] : [],
      ),
  );

const count = (source: string, token: string) => source.split(token).length - 1;
const positions = (source: string, token: string) => {
  const found: number[] = [];
  let offset = source.indexOf(token);
  while (offset >= 0) {
    found.push(offset);
    offset = source.indexOf(token, offset + token.length);
  }
  return found;
};

const guardedSource = [
  {
    file: 'controllers/pipelines.ts',
    source: readFileSync('src/controllers/pipelines.ts', 'utf8'),
    guardCount: 2,
    mutation: 'applyVersionedMutation(',
  },
  {
    file: 'controllers/pipelineHistory.ts',
    source: readFileSync('src/controllers/pipelineHistory.ts', 'utf8'),
    guardCount: 1,
    mutation: 'applyVersionedMutation(',
  },
  {
    file: 'controllers/pipelineBundleImports.ts',
    source: readFileSync('src/controllers/pipelineBundleImports.ts', 'utf8'),
    guardCount: 1,
    mutation: 'applyVersionedMutationInSession(',
  },
] as const;

describe('pipeline mutation guard structure', () => {
  it('keeps public direct writes limited to create and legacy migration', () => {
    const directWrites = matchingLines(
      /(?:PipelineModel|Pipeline)\.(create|updateOne|updateMany|replaceOne|findOneAndUpdate|findByIdAndUpdate|findOneAndReplace|deleteOne|deleteMany|findOneAndDelete)\s*\(/,
      new Set(['__tests__', 'testSupport']),
    )
      .map(line => {
        const match = line.match(
          /^src\/(.*?):\d+:.*(?:PipelineModel|Pipeline)\.(create|updateOne|updateMany|replaceOne|findOneAndUpdate|findByIdAndUpdate|findOneAndReplace|deleteOne|deleteMany|findOneAndDelete)\s*\(/,
        );
        if (match == null)
          throw new Error(`Unexpected mutation match: ${line}`);
        return `${match[1]}:${match[2]}`;
      })
      .sort();

    expect(directWrites).toEqual([
      'controllers/pipelineBundleImports.ts:create',
      'controllers/pipelines.ts:create',
      'controllers/pipelines.ts:updateOne',
    ]);
    const imports = readFileSync(
      'src/controllers/pipelineBundleImports.ts',
      'utf8',
    );
    expect(imports.indexOf('if (input.expectedVersion === 0)')).toBeLessThan(
      imports.indexOf('await PipelineModel.create('),
    );
  });

  it('guards every pipeline shared-mutation call before it can write', () => {
    for (const item of guardedSource) {
      const guardPositions = positions(
        item.source,
        'assertQueuePreservingPipelineMutation(',
      );
      const mutationPositions = positions(item.source, item.mutation);
      expect(count(item.source, 'assertQueuePreservingPipelineMutation(')).toBe(
        item.guardCount,
      );
      expect(mutationPositions).toHaveLength(item.guardCount);
      mutationPositions.forEach((position, index) =>
        expect(guardPositions.at(index)).toBeLessThan(position),
      );
      // Each write must repeat the "never turned on" check in its transaction.
      expect(count(item.source, 'await authorizeBacklogChange(')).toBe(
        item.guardCount,
      );
      expect(count(item.source, 'precondition: backlog.precondition,')).toBe(
        item.guardCount,
      );
    }

    const lifecycleCommit = readFileSync(
      'src/lifecycle/pipelineLifecycleCommit.ts',
      'utf8',
    );
    const lifecycleMutation = lifecycleCommit.indexOf(
      'await applyVersionedMutationInSession(',
    );
    const receiptGate = lifecycleCommit.lastIndexOf(
      '!allLifecycleMembersRecorded(',
      lifecycleMutation,
    );
    expect(
      count(lifecycleCommit, 'await applyVersionedMutationInSession('),
    ).toBe(1);
    expect(lifecycleCommit.indexOf("state: 'applying'")).toBeLessThan(
      lifecycleMutation,
    );
    expect(receiptGate).toBeGreaterThanOrEqual(0);
    expect(receiptGate).toBeLessThan(lifecycleMutation);

    const mutationFiles = new Set(
      matchingLines(
        /applyVersionedMutation(InSession)?\s*\(/,
        new Set(['__tests__']),
      ).map(line => line.slice(0, line.indexOf(':'))),
    );
    expect([...mutationFiles].sort()).toEqual([
      'src/controllers/pipelineBundleImports.ts',
      'src/controllers/pipelineHistory.ts',
      'src/controllers/pipelines.ts',
      'src/fleet/fleetConfigService.ts',
      'src/lifecycle/pipelineLifecycleCommit.ts',
      'src/models/versionHistory.ts',
    ]);
  });
});
