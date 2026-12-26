import {
  emitArchiveTestDiagnostic,
  setArchiveTestDiagnosticObserver,
} from '@/lake/archiveExportTestDiagnostics';

describe('private archive fixture diagnostic observer', () => {
  afterEach(() => setArchiveTestDiagnosticObserver());
  it('emits only fixed names, hints and bounded owned source frames without raw error text', () => {
    const observed: unknown[] = [];
    setArchiveTestDiagnosticObserver(value => observed.push(value));
    const error = new TypeError(
      'Authorization=synthetic-secret headers is not a function',
    );
    error.stack =
      'secret\n at query (/repos/example/packages/api/src/lake/archiveStorage.ts:123:4)\n at forged (https://credential:secret@example.test/x:123:4)';
    emitArchiveTestDiagnostic(error, 'object');
    expect(observed).toEqual([
      {
        stage: 'object',
        name: 'TypeError',
        hints: ['headers', 'authorization', 'not a function'],
        frames: [{ file: 'archiveStorage.ts', line: 123, column: 4 }],
      },
    ]);
    expect(JSON.stringify(observed)).not.toMatch(
      /synthetic|secret|credential|https|repos/,
    );
  });
  it('has no default listener and refuses installing a production observer', () => {
    emitArchiveTestDiagnostic(new Error('secret'), 'admission');
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => setArchiveTestDiagnosticObserver(() => undefined)).toThrow(
        'unavailable',
      );
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});
