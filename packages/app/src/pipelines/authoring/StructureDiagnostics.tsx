import { memo } from 'react';
import {
  pipelineStructureWarnings,
  validatePipelineStructure,
} from '@hyperdx/common-utils/dist/clicksec/pipelineStructure';
import { Alert, List, Stack, Text } from '@mantine/core';

import { isTypedDestination } from '@/pipelines/definitionEdits';
import type { PipelineDefinition, PipelineSecret } from '@/pipelines/types';

type Props = {
  definition: PipelineDefinition;
  secrets: PipelineSecret[];
};

/**
 * Only the parts of the definition these rules read. Comparing them lets a
 * pipeline-name keystroke skip revalidation and re-render entirely.
 */
const sameInputs = (previous: Props, next: Props) =>
  previous.secrets === next.secrets &&
  previous.definition.enabled === next.definition.enabled &&
  previous.definition.sources === next.definition.sources &&
  previous.definition.processors === next.definition.processors &&
  previous.definition.routes === next.definition.routes &&
  previous.definition.destinations === next.definition.destinations;

type Entry = { key: string; heading: string; detail: string };

/** Reads a nested string without asserting any intermediate shape. */
const readNestedString = (
  value: unknown,
  path: readonly string[],
): string | undefined => {
  let current: unknown = value;
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = Object.entries(current).find(([entry]) => entry === key)?.[1];
  }
  return typeof current === 'string' ? current : undefined;
};

/** Every secret reference name the definition depends on, with its location. */
const secretReferences = (definition: PipelineDefinition) => {
  const references: Array<{ name: string; where: string }> = [];
  for (const source of definition.sources) {
    if (source.kind !== 'kafka') continue;
    for (const path of [
      ['sasl', 'password', 'secretRef', 'name'],
      ['tls', 'ca', 'secretRef', 'name'],
      ['tls', 'client', 'certificate', 'secretRef', 'name'],
      ['tls', 'client', 'key', 'secretRef', 'name'],
    ]) {
      const name = readNestedString(source, path);
      if (name != null)
        references.push({ name, where: `source “${source.name}”` });
    }
  }
  for (const destination of definition.destinations) {
    if (!isTypedDestination(destination)) continue;
    const where = `destination “${destination.name}”`;
    if (destination.kind === 'splunk-hec') {
      references.push({ name: destination.token.secretRef.name, where });
    }
    if (
      (destination.kind === 'otlp-grpc' || destination.kind === 'otlp-http') &&
      destination.authorization != null
    ) {
      references.push({
        name: destination.authorization.secretRef.name,
        where,
      });
    }
    if (destination.kind === 'kafka' && destination.sasl != null) {
      references.push({
        name: destination.sasl.password.secretRef.name,
        where,
      });
    }
  }
  return references;
};

/**
 * Renders the shared structural rules as inline authoring feedback.
 *
 * Errors are what the server will reject; warnings are definitions that save
 * cleanly but silently collect or deliver nothing. Both carry the recovery
 * action, so an operator is never left with a rule and no next step. The
 * server remains authoritative — this only tells the operator earlier.
 */
function StructureDiagnostics({ definition, secrets }: Props) {
  const issues = validatePipelineStructure(definition);
  const warnings: Entry[] = pipelineStructureWarnings(definition).map(
    warning => ({
      key: `${warning.code}:${warning.path.join('.')}`,
      heading: warning.message,
      detail: warning.recovery,
    }),
  );

  const secretNames = new Set(secrets.map(secret => secret.name));
  for (const [index, reference] of secretReferences(definition).entries()) {
    if (reference.name !== '' && secretNames.has(reference.name)) continue;
    warnings.push({
      key: `secret-${index}`,
      heading:
        reference.name === ''
          ? `No managed secret is selected for ${reference.where}`
          : `${reference.where} references the managed secret “${reference.name}”, which this team has not created`,
      detail:
        'Create the managed secret, or select an existing one. Preview and delivery fail while the reference is unresolved.',
    });
  }

  if (issues.length === 0 && warnings.length === 0) return null;

  return (
    <Stack gap="sm">
      {issues.length > 0 && (
        // Mantine's Alert sets its own landmark role once it has a title, so
        // the live-region role and name live on an explicit wrapper.
        <div role="alert" aria-label="Definition problems">
          <Alert variant="danger" title="This definition will be rejected">
            <List size="sm" spacing={4}>
              {issues.map(issue => (
                <List.Item key={`${issue.code}:${issue.path.join('.')}`}>
                  <Text size="sm" fw={600} component="span">
                    {issue.path.join('.') || 'definition'}
                  </Text>
                  <Text size="sm" component="span">
                    {' — '}
                    {issue.message}
                  </Text>
                  <Text size="xs" c="var(--color-text-muted)">
                    {issue.recovery}
                  </Text>
                </List.Item>
              ))}
            </List>
          </Alert>
        </div>
      )}
      {warnings.length > 0 && (
        <div role="status" aria-label="Definition warnings">
          <Alert
            variant="warning"
            title="This definition saves but may do nothing"
          >
            <List size="sm" spacing={4}>
              {warnings.map(warning => (
                <List.Item key={warning.key}>
                  <Text size="sm">{warning.heading}</Text>
                  <Text size="xs" c="var(--color-text-muted)">
                    {warning.detail}
                  </Text>
                </List.Item>
              ))}
            </List>
          </Alert>
        </div>
      )}
    </Stack>
  );
}

export default memo(StructureDiagnostics, sameInputs);
