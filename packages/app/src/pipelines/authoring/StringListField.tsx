import { useRef, useState } from 'react';
import {
  ActionIcon,
  Button,
  Group,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';
import { IconPlus, IconTrash } from '@tabler/icons-react';

type Props = {
  /** Singular label; each row is named "<label> <n>" so rows stay distinct. */
  label: string;
  description?: string;
  values: string[];
  maxLength?: number;
  onChange: (values: string[]) => void;
};

/**
 * Edits a repeated string field (file globs, journald units, Kafka brokers).
 * Each entry keeps its own labelled input so an operator can tab through them
 * and a screen reader announces which entry has focus.
 */
export default function StringListField({
  label,
  description,
  values,
  maxLength = 16,
  onChange,
}: Props) {
  // Two entries may hold the same text (including two blank ones), so value
  // cannot be the key, and the array index is not stable across a removal.
  // Ids are assigned in the handlers that change the list -- never during
  // render -- and fall back to positional ids if the parent replaces the whole
  // array (a source kind change does exactly that).
  const [rowIds, setRowIds] = useState<number[]>(() =>
    values.map((_, index) => index),
  );
  const nextIdRef = useRef(values.length);
  const ids =
    rowIds.length === values.length ? rowIds : values.map((_, index) => index);

  const append = () => {
    setIds([...ids, (nextIdRef.current += 1)]);
    onChange([...values, '']);
  };

  const setIds = setRowIds;

  const removeAt = (index: number) => {
    setIds(ids.filter((_, position) => position !== index));
    onChange(values.filter((_, position) => position !== index));
  };

  const replace = (index: number, value: string) =>
    onChange(
      values.map((item, position) => (position === index ? value : item)),
    );

  return (
    <Stack gap={4}>
      <Text size="sm" fw={500}>
        {label}
      </Text>
      {description != null && (
        <Text size="xs" c="var(--color-text-muted)">
          {description}
        </Text>
      )}
      {values.map((value, index) => (
        <Group key={ids[index]} gap="xs" wrap="nowrap" align="center">
          <TextInput
            style={{ flex: 1 }}
            aria-label={`${label} ${index + 1}`}
            value={value}
            onChange={event => replace(index, event.currentTarget.value)}
          />
          <ActionIcon
            variant="danger"
            aria-label={`Remove ${label.toLowerCase()} ${index + 1}`}
            title={`Remove ${label.toLowerCase()} ${index + 1}`}
            disabled={values.length <= 1}
            onClick={() => removeAt(index)}
          >
            <IconTrash size={16} />
          </ActionIcon>
        </Group>
      ))}
      <Group>
        <Button
          variant="secondary"
          size="compact-xs"
          leftSection={<IconPlus size={12} />}
          disabled={values.length >= maxLength}
          onClick={append}
        >
          {`Add ${label.toLowerCase()}`}
        </Button>
      </Group>
    </Stack>
  );
}
