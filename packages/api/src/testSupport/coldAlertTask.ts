/**
 * Loads everything tasks/index.ts imports, apart from that entrypoint itself,
 * which starts a task when loaded.
 *
 * The cold-alert tests load the worker afresh in every test. The first of them
 * also had to compile about a thousand files inside its own time limit, and on
 * a busy machine that alone took over 30 seconds. Calling this while the test
 * file loads does the compiling before any limit starts. Each test still gets
 * its own new copy of every module.
 */
export function loadColdAlertModules() {
  jest.isolateModules(() => {
    jest.requireActual('@/config');
    jest.requireActual('@/pipelines/ageCli');
    jest.requireActual('@/pipelines/secrets');
    jest.requireActual('@/models/connection');
    jest.requireActual('@/models/pipelineSecret');
    jest.requireActual('@/tasks/checkAlerts');
    jest.requireActual('@/tasks/checkAlerts/providers/default');
    jest.requireActual('@/tasks/ingestThreatIntel');
    jest.requireActual('@/tasks/metrics');
    jest.requireActual('@/tasks/pingPongTask');
    jest.requireActual('@/tasks/provisionDashboards');
    jest.requireActual('@/tasks/threatIntelSchedule');
    jest.requireActual('@/tasks/tracer');
    jest.requireActual('@/tasks/types');
  });
}

/**
 * The cold-alert tests have no database. This replaces only what the alert
 * task reads and writes for messages, so the provider's own init() and tidying
 * still run. Call it inside the isolated modules, before the task is loaded.
 */
export function replaceNotificationStorage() {
  const calls = {
    prepareNotificationStorage: jest.fn(async () => undefined),
    isSenderRunning: jest.fn(async () => true),
    endUncheckedProblems: jest.fn(async () => undefined),
  };
  const { endUncheckedProblems, ...storage } = calls;
  jest.doMock('@/storage/notifications/allTeams', () => ({
    ...jest.requireActual('@/storage/notifications/allTeams'),
    ...storage,
  }));
  jest.doMock('@/tasks/checkAlerts/uncheckedProblems', () => ({
    endUncheckedProblems,
  }));
  // The sender is only looked at once the task has run for three minutes,
  // which a test process may or may not have.
  jest.spyOn(process, 'uptime').mockReturnValue(181);
  return {
    /** Each was called once, or none if the task never started. */
    expectCalled: (once: boolean) => {
      for (const call of Object.values(calls))
        expect(call).toHaveBeenCalledTimes(once ? 1 : 0);
    },
  };
}
