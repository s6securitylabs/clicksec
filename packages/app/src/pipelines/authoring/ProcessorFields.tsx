import { processorIssues } from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';
import {
  ActionIcon,
  Button,
  Checkbox,
  Group,
  NumberInput,
  Select,
  Stack,
  TagsInput,
  Text,
  TextInput,
} from '@mantine/core';
import { IconPlus, IconTrash } from '@tabler/icons-react';

import { type ApplyEdit, updateProcessor } from '@/pipelines/definitionEdits';
import type { PipelineProcessorShape } from '@/pipelines/types';

import StringListField from './StringListField';
import { useRowIds } from './useRowIds';

type Props = {
  processor: PipelineProcessorShape;
  index: number;
  applyEdit: ApplyEdit;
};

const REDACTION_CLASS_LABELS = [
  { value: 'payment-card', label: 'Payment card numbers' },
  { value: 'email', label: 'Email addresses' },
  { value: 'bearer-token', label: 'Bearer tokens' },
  { value: 'aws-access-key-id', label: 'AWS access key IDs' },
];

const asString = (value: unknown) => (typeof value === 'string' ? value : '');
const asStrings = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
const asAttributes = (value: unknown) =>
  Array.isArray(value)
    ? value.map((item: unknown) => ({
        key: asString(item != null ? Reflect.get(Object(item), 'key') : ''),
        value: asString(item != null ? Reflect.get(Object(item), 'value') : ''),
      }))
    : [];

function Issues({ messages }: { messages: string[] }) {
  if (messages.length === 0) return null;
  return (
    <Stack gap={2}>
      {[...new Set(messages)].map(message => (
        <Text key={message} size="xs" variant="danger">
          {message}
        </Text>
      ))}
    </Stack>
  );
}

/**
 * Typed parameters for one C05 processor. Every field is structured: there is
 * no expression, pattern or config fragment to type, and the shared schema
 * that the server enforces reports each problem next to its field.
 */
export default function ProcessorFields({
  processor,
  index,
  applyEdit,
}: Props) {
  const enrichmentRowIds = useRowIds(
    processor.preset === 'enrich/static'
      ? asAttributes(processor.attributes).length
      : 0,
  );
  const patch = (next: Record<string, unknown>) =>
    applyEdit(current => updateProcessor(current, index, next));
  const issues = processorIssues(processor);
  const errorAt = (path: string) =>
    issues.find(issue => issue.path === path)?.message;
  const issuesUnder = (prefix: string) =>
    issues
      .filter(
        issue => issue.path === prefix || issue.path.startsWith(`${prefix}.`),
      )
      .map(issue => issue.message);

  switch (processor.preset) {
    case 'filter/drop':
      return (
        <Stack gap="xs">
          <Group grow align="flex-start">
            <Select
              size="xs"
              label="Match on"
              data={[
                { value: 'record', label: 'Record attribute' },
                { value: 'resource', label: 'Resource attribute' },
              ]}
              value={asString(processor.scope) || 'record'}
              allowDeselect={false}
              onChange={scope => scope != null && patch({ scope })}
            />
            <TextInput
              size="xs"
              label="Attribute key"
              value={asString(processor.attribute)}
              error={errorAt('attribute')}
              onChange={event =>
                patch({ attribute: event.currentTarget.value })
              }
            />
          </Group>
          <StringListField
            label="Drop when value is"
            description="Exact match. Records without the attribute are kept. Applies to logs only."
            values={asStrings(processor.values)}
            onChange={values => patch({ values })}
          />
          <Issues messages={issuesUnder('values')} />
        </Stack>
      );
    case 'sample/probabilistic':
      return (
        <Group grow align="flex-start">
          <NumberInput
            size="xs"
            label="Keep percentage"
            min={0.01}
            max={99.99}
            decimalScale={2}
            value={
              typeof processor.percentage === 'number'
                ? processor.percentage
                : ''
            }
            error={errorAt('percentage')}
            onChange={value =>
              patch({
                percentage: typeof value === 'number' ? value : undefined,
              })
            }
          />
          <TextInput
            size="xs"
            label="Sampling key attribute"
            description="Records sharing a value are kept or dropped together. Records without this attribute are kept. Applies to logs only."
            value={asString(processor.keyAttribute)}
            error={errorAt('keyAttribute')}
            onChange={event =>
              patch({ keyAttribute: event.currentTarget.value })
            }
          />
        </Group>
      );
    case 'redact/sensitive':
      return (
        <Stack gap="xs">
          <TagsInput
            size="xs"
            label="Attribute keys to mask"
            description="The whole value of each named attribute is replaced with ****."
            value={asStrings(processor.attributeKeys)}
            onChange={attributeKeys => patch({ attributeKeys })}
          />
          <Checkbox.Group
            label="Value classes to mask"
            description="Value classes also mask matching text in the event body, so masked events no longer carry the original bytes. ClickSec identity attributes are never masked."
            value={asStrings(processor.valueClasses)}
            onChange={valueClasses => patch({ valueClasses })}
          >
            <Group gap="md" mt={4}>
              {REDACTION_CLASS_LABELS.map(({ value, label }) => (
                <Checkbox key={value} size="xs" value={value} label={label} />
              ))}
            </Group>
          </Checkbox.Group>
          <Issues
            messages={[
              ...issuesUnder('attributeKeys'),
              ...issuesUnder('valueClasses'),
            ]}
          />
        </Stack>
      );
    case 'enrich/static': {
      const attributes = asAttributes(processor.attributes);
      const setAttributes = (next: typeof attributes) =>
        patch({ attributes: next });
      return (
        <Stack gap="xs">
          <Text size="xs" c="var(--color-text-muted)">
            Added only when a record does not already carry the attribute. Keys
            starting with clicksec. are reserved.
          </Text>
          {attributes.map((attribute, row) => (
            <Group
              key={enrichmentRowIds[row]}
              gap="xs"
              align="flex-start"
              wrap="nowrap"
            >
              <TextInput
                size="xs"
                style={{ flex: 1 }}
                aria-label={`Enrichment key ${row + 1}`}
                placeholder="Key"
                value={attribute.key}
                error={errorAt(`attributes.${row}.key`)}
                onChange={event =>
                  setAttributes(
                    attributes.map((item, position) =>
                      position === row
                        ? { ...item, key: event.currentTarget.value }
                        : item,
                    ),
                  )
                }
              />
              <TextInput
                size="xs"
                style={{ flex: 1 }}
                aria-label={`Enrichment value ${row + 1}`}
                placeholder="Value"
                value={attribute.value}
                error={errorAt(`attributes.${row}.value`)}
                onChange={event =>
                  setAttributes(
                    attributes.map((item, position) =>
                      position === row
                        ? { ...item, value: event.currentTarget.value }
                        : item,
                    ),
                  )
                }
              />
              <ActionIcon
                variant="danger"
                aria-label={`Remove enrichment ${row + 1}`}
                disabled={attributes.length <= 1}
                onClick={() =>
                  setAttributes(
                    attributes.filter((_, position) => position !== row),
                  )
                }
              >
                <IconTrash size={16} />
              </ActionIcon>
            </Group>
          ))}
          <Issues
            messages={issues
              .filter(issue => issue.path === 'attributes')
              .map(issue => issue.message)}
          />
          <Group>
            <Button
              variant="secondary"
              size="compact-xs"
              leftSection={<IconPlus size={12} />}
              disabled={attributes.length >= 16}
              onClick={() =>
                setAttributes([...attributes, { key: '', value: '' }])
              }
            >
              Add attribute
            </Button>
          </Group>
        </Stack>
      );
    }
    default:
      return null;
  }
}
