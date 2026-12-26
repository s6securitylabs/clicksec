import {
  AlertState,
  AlertThresholdType,
  DisplayType,
} from '@hyperdx/common-utils/dist/types';
import { act, renderHook } from '@testing-library/react';

import { type Dashboard, type Tile } from '@/dashboard';
import { useDashboardTileEditor } from '@/hooks/useDashboardTileEditor';

const tile: Tile = {
  id: 'events',
  x: 0,
  y: 0,
  w: 12,
  h: 4,
  config: {
    name: 'Events',
    displayType: DisplayType.Search,
    source: 'logs',
    select: 'Body',
    where: '',
  },
};
const dashboard: Dashboard = {
  id: 'security',
  name: 'Security',
  tiles: [tile],
  tags: [],
};

it.each(['edit', 'delete'] as const)(
  'rejects a draft whose original tile changed by %s',
  change => {
    const { result, rerender } = renderHook(useDashboardTileEditor, {
      initialProps: dashboard,
    });
    act(() => result.current.setEditedTile(tile));
    expect(result.current.isDraftCurrent()).toBe(true);
    const changed = {
      ...tile,
      config: { ...tile.config, name: 'Changed elsewhere' },
    };
    rerender({ ...dashboard, tiles: change === 'edit' ? [changed] : [] });
    expect(result.current.isDraftCurrent()).toBe(false);
    expect(result.current.editedTile).toEqual(tile);
    act(() => result.current.setEditedTile(undefined));
    expect(result.current.editedTile).toBeUndefined();
    expect(result.current.isDraftCurrent()).toBe(true);
  },
);

it('allows an unrelated dashboard change and resets the base when an editor is reopened', () => {
  const { result, rerender } = renderHook(useDashboardTileEditor, {
    initialProps: dashboard,
  });
  act(() => result.current.setEditedTile(tile));
  rerender({ ...dashboard, name: 'Renamed', tiles: [{ ...tile }] });
  expect(result.current.isDraftCurrent()).toBe(true);
  const changed = {
    ...tile,
    config: { ...tile.config, name: 'Latest events' },
  };
  rerender({ ...dashboard, tiles: [changed] });
  act(() => result.current.setEditedTile(changed));
  expect(result.current.isDraftCurrent()).toBe(true);
});

it('allows a new tile without resurrecting a previously deleted tile', () => {
  const { result } = renderHook(useDashboardTileEditor, {
    initialProps: dashboard,
  });
  act(() => result.current.setEditedTile({ ...tile, id: 'new' }));
  expect(result.current.isDraftCurrent()).toBe(true);
});

const alert: NonNullable<Tile['config']['alert']> = {
  id: 'alert',
  interval: '1m',
  threshold: 1,
  thresholdType: AlertThresholdType.ABOVE,
  channel: { type: 'webhook', webhookId: 'original-webhook' },
  state: AlertState.OK,
};
const alertedTile: Tile = {
  ...tile,
  config: { ...tile.config, alert },
};

it('keeps the draft current when a read changes only alert evaluation metadata', () => {
  const { result, rerender } = renderHook(useDashboardTileEditor, {
    initialProps: { ...dashboard, tiles: [alertedTile] },
  });
  act(() => result.current.setEditedTile(alertedTile));
  const evaluated = {
    ...alertedTile,
    config: {
      ...alertedTile.config,
      alert: {
        ...alert,
        state: AlertState.ALERT,
        updatedAt: '2026-10-08T12:00:00.000Z',
        executionErrors: [
          { type: 'QUERY_ERROR', message: 'Evaluation failed' },
        ],
        createdBy: { email: 'author@example.test' },
        team: 'team',
        dashboard: dashboard.id,
        tileId: tile.id,
        __v: 2,
      },
    },
  };
  rerender({ ...dashboard, tiles: [evaluated] });
  expect(result.current.isDraftCurrent()).toBe(true);
  expect(result.current.editedTile).toEqual(alertedTile);
});

const alertConfigurationChanges: [
  string,
  Partial<NonNullable<Tile['config']['alert']>>,
][] = [
  ['interval', { interval: '5m' }],
  ['threshold', { threshold: 2 }],
  ['threshold type', { thresholdType: AlertThresholdType.BELOW }],
  ['upper threshold', { thresholdMax: 5 }],
  ['channel', { channel: { type: 'webhook', webhookId: 'new-webhook' } }],
  ['schedule offset', { scheduleOffsetMinutes: 1 }],
  ['schedule start', { scheduleStartAt: '2026-10-08T12:00:00.000Z' }],
  ['name', { name: 'Renamed alert' }],
  ['message', { message: 'New notification' }],
  ['note', { note: 'New operator note' }],
  ['consecutive windows', { numConsecutiveWindows: 2 }],
  [
    'silence',
    {
      silenced: {
        by: 'operator',
        at: '2026-10-08T12:00:00.000Z',
        until: '2026-10-08T13:00:00.000Z',
      },
    },
  ],
];

it.each(alertConfigurationChanges)(
  'rejects a draft when alert %s configuration changes',
  (_name, change) => {
    const { result, rerender } = renderHook(useDashboardTileEditor, {
      initialProps: { ...dashboard, tiles: [alertedTile] },
    });
    act(() => result.current.setEditedTile(alertedTile));
    rerender({
      ...dashboard,
      tiles: [
        {
          ...alertedTile,
          config: { ...alertedTile.config, alert: { ...alert, ...change } },
        },
      ],
    });
    expect(result.current.isDraftCurrent()).toBe(false);
  },
);

it.each(['add', 'remove'] as const)(
  'rejects a draft when an alert is %s',
  change => {
    const base = change === 'add' ? tile : alertedTile;
    const next = change === 'add' ? alertedTile : tile;
    const { result, rerender } = renderHook(useDashboardTileEditor, {
      initialProps: { ...dashboard, tiles: [base] },
    });
    act(() => result.current.setEditedTile(base));
    rerender({ ...dashboard, tiles: [next] });
    expect(result.current.isDraftCurrent()).toBe(false);
  },
);

it.each(['query', 'layout'] as const)(
  'still rejects a real %s edit alongside alert runtime changes',
  change => {
    const { result, rerender } = renderHook(useDashboardTileEditor, {
      initialProps: { ...dashboard, tiles: [alertedTile] },
    });
    act(() => result.current.setEditedTile(alertedTile));
    rerender({
      ...dashboard,
      tiles: [
        {
          ...alertedTile,
          x: change === 'layout' ? 1 : alertedTile.x,
          config: {
            ...alertedTile.config,
            where: change === 'query' ? "SeverityText = 'WARN'" : '',
            alert: { ...alert, state: AlertState.ALERT },
          },
        },
      ],
    });
    expect(result.current.isDraftCurrent()).toBe(false);
  },
);
