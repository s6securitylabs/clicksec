import { Card, Divider, SimpleGrid, Stack, Text } from '@mantine/core';

import FleetCredentialOperations from './FleetCredentialOperations';
import FleetReferenceImageOperation from './FleetReferenceImageOperation';
import FleetRolloutOperations, {
  type FleetRolloutOperationsProps,
} from './FleetRolloutOperations';
import type {
  EnrollmentTokenRecord,
  FleetConfig,
  FleetConfigContent,
  FleetRole,
  IssuedEnrollmentToken,
} from './types';

type Props = FleetRolloutOperationsProps & {
  tokens: EnrollmentTokenRecord[];
  onRotateCredential: (input: {
    gracePeriodMinutes: number;
  }) => Promise<{ newApiKey: string }>;
  onIssueEnrollment: (input: {
    instanceUid: string;
    role?: FleetRole;
    expiresInMinutes: number;
  }) => Promise<IssuedEnrollmentToken>;
  onRevokeEnrollment: (tokenId: string) => Promise<unknown>;
  onUpdateConfig?: (input: {
    expectedVersion: number;
    content: FleetConfigContent;
    reason: string;
  }) => Promise<FleetConfig>;
  config: FleetConfig;
};

export default function FleetOperations(props: Props) {
  return (
    <section aria-labelledby="fleet-operations-title">
      <Text component="h2" id="fleet-operations-title" fw={600} mb="xs">
        Guarded operations
      </Text>
      <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="sm">
        <Card withBorder padding="md">
          <FleetRolloutOperations
            config={props.config}
            disabled={props.disabled}
            onPreview={props.onPreview}
            onStart={props.onStart}
            onRollback={props.onRollback}
            onConflict={props.onConflict}
          />
        </Card>
        <Card withBorder padding="md">
          <Stack gap="md">
            <FleetCredentialOperations
              tokens={props.tokens}
              onRotateCredential={props.onRotateCredential}
              onIssueEnrollment={props.onIssueEnrollment}
              onRevokeEnrollment={props.onRevokeEnrollment}
              onConflict={props.onConflict}
            />
            <Divider />
            <FleetReferenceImageOperation
              config={props.config}
              onUpdateConfig={props.onUpdateConfig}
              onConflict={props.onConflict}
            />
          </Stack>
        </Card>
      </SimpleGrid>
    </section>
  );
}
