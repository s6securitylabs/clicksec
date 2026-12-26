import archiveRouter from '@/routers/api/pipelineArchiveExports';

describe('native archive product router', () => {
  it('loads under the production CommonJS module runtime', () => {
    expect(typeof archiveRouter).toBe('function');
    expect(archiveRouter.stack.length).toBeGreaterThan(0);
  });
});
