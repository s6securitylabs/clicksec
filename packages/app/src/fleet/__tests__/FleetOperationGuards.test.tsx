import type { ReactElement } from 'react';
import { MantineProvider } from '@mantine/core';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import FleetReferenceImageOperation from '@/fleet/FleetReferenceImageOperation';
import FleetRolloutOperations from '@/fleet/FleetRolloutOperations';
import type { FleetConfig, FleetRolloutPreview } from '@/fleet/types';

const renderGuard = (ui: ReactElement) =>
  render(ui, {
    wrapper: ({ children }) => <MantineProvider>{children}</MantineProvider>,
  });

const config: FleetConfig = {
  team: 'team',
  schemaVersion: 1,
  version: 4,
  lastKnownGoodVersion: 3,
  content: {
    image: {
      repository: 'collector/old',
      digest: `sha256:${'a'.repeat(64)}`,
      expectedServiceVersion: '1.0',
    },
  },
};
const preview: FleetRolloutPreview = {
  selector: { role: 'edge' },
  toVersion: 4,
  targetCount: 1,
  imageIntent: null,
  targets: [],
  truncated: false,
};
const callbacks = () => ({
  disabled: false,
  onPreview: jest.fn().mockResolvedValue(preview),
  onStart: jest.fn().mockResolvedValue({}),
  onRollback: jest.fn().mockResolvedValue({}),
  onConflict: jest.fn().mockResolvedValue(undefined),
});

it.each(['Label equals (key)', 'Target config version'])(
  'requires a new preview after changing %s',
  async label => {
    const user = userEvent.setup();
    renderGuard(<FleetRolloutOperations config={config} {...callbacks()} />);
    await user.type(
      screen.getByRole('textbox', { name: 'Reason' }),
      'Reviewed change',
    );
    await user.click(screen.getByRole('button', { name: 'Preview rollout' }));
    expect(await screen.findByText('1 agents affected')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(label), {
      target: { value: label.startsWith('Label') ? 'region' : '3' },
    });
    expect(
      screen.getByRole('button', { name: 'Start rollout' }),
    ).toBeDisabled();
    expect(screen.queryByText('1 agents affected')).not.toBeInTheDocument();
  },
);

it('does not revive an old preview that completes after the selector changes', async () => {
  const user = userEvent.setup();
  let resolve: (value: FleetRolloutPreview) => void = () => undefined;
  const pending = new Promise<FleetRolloutPreview>(done => {
    resolve = done;
  });
  const props = {
    ...callbacks(),
    onPreview: jest.fn().mockReturnValue(pending),
  };
  renderGuard(<FleetRolloutOperations config={config} {...props} />);
  await user.type(
    screen.getByRole('textbox', { name: 'Reason' }),
    'Reviewed change',
  );
  await user.click(screen.getByRole('button', { name: 'Preview rollout' }));
  fireEvent.change(screen.getByLabelText('Label equals (key)'), {
    target: { value: 'region' },
  });
  await act(async () => resolve(preview));
  expect(screen.getByRole('button', { name: 'Start rollout' })).toBeDisabled();
  expect(screen.queryByText('1 agents affected')).not.toBeInTheDocument();
});

it('invalidates an open confirmation on background config change and requires explicit re-preview', async () => {
  const user = userEvent.setup();
  const props = callbacks();
  const view = renderGuard(
    <FleetRolloutOperations config={config} {...props} />,
  );
  await user.type(
    screen.getByRole('textbox', { name: 'Reason' }),
    'Reviewed change',
  );
  await user.click(screen.getByRole('button', { name: 'Preview rollout' }));
  await user.click(screen.getByRole('button', { name: 'Start rollout' }));
  const confirm = await screen.findByRole('button', {
    name: 'Confirm start for 1 agents',
  });
  view.rerender(
    <FleetRolloutOperations config={{ ...config, version: 5 }} {...props} />,
  );
  expect(confirm).toBeDisabled();
  await user.click(confirm);
  expect(props.onStart).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Preview rollout' }));
  await user.click(screen.getByRole('button', { name: 'Start rollout' }));
  await user.click(
    await screen.findByRole('button', { name: 'Confirm start for 1 agents' }),
  );
  expect(props.onStart).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedVersion: 5,
      toVersion: 4,
      reason: 'Reviewed change',
    }),
  );
});

it('keeps image edits attached to their base version until explicitly reloaded', async () => {
  const user = userEvent.setup();
  const update = jest.fn().mockResolvedValue({});
  const props = { onUpdateConfig: update, onConflict: jest.fn() };
  const view = renderGuard(
    <FleetReferenceImageOperation config={config} {...props} />,
  );
  await user.clear(screen.getByLabelText('Image repository'));
  await user.type(screen.getByLabelText('Image repository'), 'collector/draft');
  await user.type(
    screen.getByLabelText('Image change reason'),
    'Upgrade reviewed',
  );
  const latest: FleetConfig = {
    ...config,
    version: 5,
    content: {
      image: {
        repository: 'collector/concurrent',
        digest: `sha256:${'b'.repeat(64)}`,
        expectedServiceVersion: '2.0',
      },
    },
  };
  update.mockResolvedValue({ ...latest, version: 6 });
  view.rerender(<FleetReferenceImageOperation config={latest} {...props} />);
  expect(screen.getByLabelText('Image repository')).toHaveValue(
    'collector/draft',
  );
  expect(
    screen.getByRole('button', { name: 'Save reference image' }),
  ).toBeDisabled();
  await user.click(
    screen.getByRole('button', { name: 'Load latest image intent' }),
  );
  expect(screen.getByLabelText('Image repository')).toHaveValue(
    'collector/concurrent',
  );
  expect(screen.getByLabelText('Image change reason')).toHaveValue('');
  await user.type(
    screen.getByLabelText('Image change reason'),
    'Latest image reviewed',
  );
  await user.click(
    screen.getByRole('button', { name: 'Save reference image' }),
  );
  expect(update).toHaveBeenCalledWith({
    expectedVersion: 5,
    content: latest.content,
    reason: 'Latest image reviewed',
  });
});

it.each([5, 6])(
  'recognizes its saved image version while retaining the guard at observed version %s',
  async observedVersion => {
    const user = userEvent.setup();
    const saved: FleetConfig = { ...config, version: 5 };
    const observed: FleetConfig = { ...saved, version: observedVersion };
    const update = jest.fn(async () => {
      view.rerender(
        <FleetReferenceImageOperation config={observed} {...props} />,
      );
      return saved;
    });
    const props = { onUpdateConfig: update, onConflict: jest.fn() };
    const view = renderGuard(
      <FleetReferenceImageOperation config={config} {...props} />,
    );
    await user.type(
      screen.getByLabelText('Image change reason'),
      'Reviewed save',
    );
    await user.click(
      screen.getByRole('button', { name: 'Save reference image' }),
    );
    expect(
      await screen.findByText(/Reference image intent saved/),
    ).toBeInTheDocument();
    if (observedVersion === saved.version) {
      expect(
        screen.queryByText('Fleet configuration changed'),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Save reference image' }),
      ).toBeEnabled();
      await user.click(
        screen.getByRole('button', { name: 'Save reference image' }),
      );
      expect(update).toHaveBeenLastCalledWith(
        expect.objectContaining({ expectedVersion: 5 }),
      );
    } else {
      expect(
        screen.getByText('Fleet configuration changed'),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Save reference image' }),
      ).toBeDisabled();
    }
  },
);
