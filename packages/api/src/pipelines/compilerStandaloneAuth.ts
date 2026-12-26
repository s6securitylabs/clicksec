import type { CollectorConfig } from '@/pipelines/baseline';

export const applyStandaloneAuth = (
  config: CollectorConfig,
  kind: 'bearer' | 'oidc' | undefined,
) => {
  if (kind == null) return;
  const receiver = config.receivers['otlp/hyperdx'];
  if (receiver == null) throw new Error('otlp/hyperdx receiver not found');
  const extensionId =
    kind === 'bearer' ? 'bearertokenauth/hyperdx' : 'oidc/hyperdx';
  config.extensions = {
    ...config.extensions,
    [extensionId]:
      kind === 'bearer'
        ? { scheme: '', tokens: ['${env:OTLP_AUTH_TOKEN}'] }
        : {
            issuer_url: '${env:OIDC_ISSUER_URL}',
            audience: '${env:OIDC_AUDIENCE}',
          },
  };
  receiver.protocols.grpc.auth = { authenticator: extensionId };
  receiver.protocols.http.auth = { authenticator: extensionId };
  config.service.extensions = [
    ...new Set([...config.service.extensions, extensionId]),
  ];
};
