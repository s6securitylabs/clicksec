import { ActionIcon, Group } from '@mantine/core';
import { IconArrowDown, IconArrowUp, IconTrash } from '@tabler/icons-react';

type Props = {
  /** Singular noun used to build each control's accessible name. */
  noun: string;
  index: number;
  count: number;
  onMove?: (offset: number) => void;
  onRemove: () => void;
  removeDisabled?: boolean;
};

/**
 * Reorder and remove controls for one entry of an authoring list. Every control
 * is a real button so it stays in the tab order, and the two reorder controls
 * are disabled rather than hidden at the ends of the list so the row's control
 * set does not change shape as the operator moves it.
 */
export default function ListRowControls({
  noun,
  index,
  count,
  onMove,
  onRemove,
  removeDisabled = false,
}: Props) {
  return (
    <Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
      {onMove != null && (
        <>
          <ActionIcon
            variant="subtle"
            aria-label={`Move ${noun} up`}
            title={`Move ${noun} up`}
            disabled={index === 0}
            onClick={() => onMove(-1)}
          >
            <IconArrowUp size={16} />
          </ActionIcon>
          <ActionIcon
            variant="subtle"
            aria-label={`Move ${noun} down`}
            title={`Move ${noun} down`}
            disabled={index === count - 1}
            onClick={() => onMove(1)}
          >
            <IconArrowDown size={16} />
          </ActionIcon>
        </>
      )}
      <ActionIcon
        variant="danger"
        aria-label={`Remove ${noun}`}
        title={`Remove ${noun}`}
        disabled={removeDisabled}
        onClick={onRemove}
      >
        <IconTrash size={16} />
      </ActionIcon>
    </Group>
  );
}
