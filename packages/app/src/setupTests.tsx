import React from 'react';
/* Polyfills for browser APIs in Node.js test environment */
import { TextDecoder, TextEncoder } from 'util';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { configure, render } from '@testing-library/react';
import structuredClone from '@ungap/structured-clone';

import '@testing-library/jest-dom';

// The rest of a timed-out test must not reach the next test's page.
jest.mock('@testing-library/react', () =>
  jest
    .requireActual<typeof import('@/testTimeoutGuard')>('@/testTimeoutGuard')
    .guardTestingLibrary(jest.requireActual('@testing-library/react')),
);

// findBy and waitFor give up after one second by default, which a busy machine
// can use up on a single render. They still return as soon as they can.
configure({ asyncUtilTimeout: 5000 });

// A test that timed out inside waitFor or a user-event call leaves this off.
beforeEach(() => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
});

global.TextEncoder = TextEncoder as any;
global.TextDecoder = TextDecoder as any;

/* Mocks for mantine */
class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.ResizeObserver = ResizeObserver;
Object.defineProperty(window, 'matchMedia', {
  value: () => ({
    matches: false,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }),
});

global.renderWithMantine = (ui: React.ReactElement) => {
  return render(
    <MantineProvider>
      <Notifications />
      {ui}
    </MantineProvider>,
  );
};

if (!globalThis.structuredClone) {
  // @ts-expect-error this is a correct polyfill
  globalThis.structuredClone = structuredClone;
}

declare global {
  function renderWithMantine(ui: React.ReactElement): ReturnType<typeof render>;
}
