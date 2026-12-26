import { useCallback, useRef, useState } from 'react';
import { isEqual, pick } from 'lodash';
import { ChartAlertBaseSchema } from '@hyperdx/common-utils/dist/types';

import { type Dashboard, type Tile } from '@/dashboard';

// Canonical reads enrich alerts with evaluation state and execution metadata.
// Only their editable configuration should invalidate an open tile draft.
const editableAlertFields = ChartAlertBaseSchema.omit({
  id: true,
  state: true,
}).keyof().options;

function editableTile(tile: Tile | undefined) {
  if (!tile) return undefined;
  return {
    ...tile,
    config: {
      ...tile.config,
      alert: tile.config.alert && pick(tile.config.alert, editableAlertFields),
    },
  };
}

export function useDashboardTileEditor(dashboard: Dashboard | undefined) {
  const [editedTile, setEditedTileState] = useState<Tile | undefined>();
  const baseTileRef = useRef<Tile | undefined>(undefined);
  const setEditedTile = useCallback(
    (tile: Tile | undefined) => {
      baseTileRef.current = dashboard?.tiles.find(
        current => current.id === tile?.id,
      );
      setEditedTileState(tile);
    },
    [dashboard?.tiles],
  );
  const isDraftCurrent = () => {
    const base = baseTileRef.current;
    return (
      base == null ||
      isEqual(
        editableTile(base),
        editableTile(dashboard?.tiles.find(tile => tile.id === base.id)),
      )
    );
  };

  return { editedTile, setEditedTile, isDraftCurrent };
}
