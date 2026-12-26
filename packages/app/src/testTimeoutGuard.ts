/**
 * Stops a timed-out test from touching the next test's page.
 *
 * Jest reports a timeout but cannot stop the test body, so a slow
 * `user.type()` used to carry on typing into whatever had focus next. The Jest
 * environment (scripts/jest-environment.js) knows which body each call comes from.
 * Here, every Testing Library call made by a timed-out body is parked for good
 * or refused. user-event and fireEvent both go through these same wrappers.
 */
import type * as TestingLibrary from '@testing-library/react';

type Guard = {
  hasTimedOut: () => boolean;
  stop: () => Promise<never>;
};

// Absent when a file picks its own environment with a docblock.
const guard: Guard | undefined = Reflect.get(
  globalThis,
  Symbol.for('clicksec.jestTimeoutGuard'),
);

const refuseIfTimedOut = () => {
  if (guard?.hasTimedOut())
    throw new Error('This test has already timed out and must not continue');
};

/** Settles like `work`, or never if the test has timed out by then. */
async function orStop<T>(work: () => Promise<T>): Promise<T> {
  if (guard?.hasTimedOut()) return guard.stop();
  try {
    return await work();
  } finally {
    if (guard?.hasTimedOut()) await guard.stop();
  }
}

function guarded<A extends unknown[], R>(call: (...args: A) => R) {
  return (...args: A) => {
    refuseIfTimedOut();
    return call(...args);
  };
}

/** @public Loaded by name in setupTests.tsx. */
export const guardTestingLibrary = (
  library: typeof TestingLibrary,
): typeof TestingLibrary => {
  if (!guard) return library;
  const { asyncWrapper, eventWrapper, unstable_advanceTimersWrapper } =
    library.getConfig();
  library.configure({
    // user-event calls, waitFor and findBy. The check sits inside the
    // library's own wrapper so that a parked call never reaches the code that
    // puts React's act setting back, which by then belongs to the next test.
    asyncWrapper: callback => asyncWrapper(() => orStop(callback)),
    // Every single DOM event, so typing stops at the next key.
    eventWrapper: callback => {
      refuseIfTimedOut();
      return eventWrapper(callback);
    },
    // waitFor moves fake timers on, and they are shared with the next test.
    unstable_advanceTimersWrapper: callback =>
      guard.hasTimedOut()
        ? guard.stop()
        : unstable_advanceTimersWrapper(callback),
  });

  return {
    ...library,
    render: guarded(library.render) as typeof library.render,
    renderHook: guarded(library.renderHook) as typeof library.renderHook,
    act: guarded(library.act) as typeof library.act,
  };
};
