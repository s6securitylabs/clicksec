import { Box, Card, Divider, Stack, Text } from '@mantine/core';

import EmailChannelsSection from './EmailChannelsSection';
import WebhooksSection from './WebhooksSection';

export default function IntegrationsSection() {
  return (
    <Box id="integrations" data-testid="integrations-section">
      <Text size="md">Integrations</Text>
      <Divider my="md" />
      <Card>
        <Stack gap="md">
          <WebhooksSection />
          <EmailChannelsSection />
        </Stack>
      </Card>
    </Box>
  );
}
