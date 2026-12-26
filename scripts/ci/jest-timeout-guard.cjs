// Keeps a timed-out test away from the tests that run after it.
//
// Jest cannot stop a test: when the limit passes it reports the failure and
// moves on, while the old test body carries on in the background. It can then
// type into the next test's page, or put back process.env halfway through it.
//
// This wraps a Jest environment so that every test and hook body knows whether
// it has timed out, however deep in promises or timers it is. After a timeout
// Jest also waits, for a limited time, until the old body has finished or has
// been stopped before it runs the clean-up hooks and the next test. The
// timed-out test still fails; nothing here extends its limit or retries it.
const { AsyncLocalStorage } = require('node:async_hooks');

const GUARD = Symbol.for('clicksec.jestTimeoutGuard');

// Bodies that take `done`, and generators, are left alone: Jest inspects the
// function itself to recognise them.
const canWrap = fn =>
  typeof fn === 'function' &&
  fn.length === 0 &&
  fn.constructor?.name !== 'GeneratorFunction';

const withTimeoutGuard = (Environment, { graceMs }) =>
  class extends Environment {
    constructor(...args) {
      super(...args);
      this.guardContext = new AsyncLocalStorage();
      this.guardOriginals = new WeakMap();
      this.guardRuns = new WeakMap();
      this.global[GUARD] = {
        // True when called from a test or hook body that has timed out.
        hasTimedOut: () => this.guardContext.getStore()?.timedOut === true,
        // True in the clean-up hooks that follow a test that timed out.
        testTimedOut: () => this.guardLastTest?.timedOut === true,
        // Awaiting this parks a timed-out body for good.
        stop: () => {
          this.guardContext.getStore()?.finish();
          return new Promise(() => {});
        },
      };
    }

    async handleTestEvent(event, state) {
      await super.handleTestEvent?.(event, state);
      switch (event.name) {
        case 'test_fn_start':
          this.guardBody(event.test);
          this.guardLastTest = this.guardRuns.get(event.test);
          break;
        case 'hook_start':
          this.guardBody(event.hook);
          break;
        case 'test_fn_failure':
        // `it.failing` reports a timeout as a success.
        case 'test_fn_success':
          await this.waitForLateBody(event.test);
          break;
        case 'hook_failure':
          await this.waitForLateBody(event.hook);
          break;
      }
    }

    guardBody(owner) {
      // Hooks and retried tests come through here more than once.
      const original = this.guardOriginals.get(owner) ?? owner.fn;
      if (!canWrap(original)) return;
      this.guardOriginals.set(owner, original);
      const run = { settled: false, timedOut: false };
      run.finished = new Promise(resolve => {
        run.finish = () => {
          run.settled = true;
          resolve();
        };
      });
      this.guardRuns.set(owner, run);
      const context = this.guardContext;
      owner.fn = function () {
        return context.run(run, () => {
          let result;
          try {
            result = original.call(this);
          } catch (error) {
            run.finish();
            throw error;
          }
          if (typeof result?.then === 'function')
            result.then(run.finish, run.finish);
          else run.finish();
          return result;
        });
      };
    }

    async waitForLateBody(owner) {
      const run = this.guardRuns.get(owner);
      // A body that passed or failed by itself has already finished.
      if (!run || run.settled) return;
      run.timedOut = true;
      let timer;
      await Promise.race([
        run.finished,
        new Promise(resolve => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
      clearTimeout(timer);
    }
  };

module.exports = { withTimeoutGuard };
