import type { PipelineDestination } from '@/pipelines/destinations';

type SecretReference = Readonly<{
  secretRef: Readonly<{ kind: 'env'; name: string }>;
}>;
type PipelineWithSecretReferences = Readonly<{
  sources: ReadonlyArray<
    Readonly<{
      kind: string;
      sasl?: Readonly<{ password: SecretReference }>;
      tls?: Readonly<{
        ca?: SecretReference;
        client?: Readonly<{
          certificate: SecretReference;
          key: SecretReference;
        }>;
      }>;
    }>
  >;
  destinations: PipelineDestination[];
}>;

export const pipelineSecretReferenceNames = (
  definition: PipelineWithSecretReferences,
): Set<string> => {
  const sourceReferences = definition.sources.flatMap(source => {
    if (source.kind !== 'kafka') return [];
    return [
      ...(source.sasl == null ? [] : [source.sasl.password.secretRef.name]),
      ...(source.tls?.ca == null ? [] : [source.tls.ca.secretRef.name]),
      ...(source.tls?.client == null
        ? []
        : [
            source.tls.client.certificate.secretRef.name,
            source.tls.client.key.secretRef.name,
          ]),
    ];
  });
  const destinationReferences = definition.destinations.flatMap(destination => {
    switch (destination.kind) {
      case 'otlp-grpc':
      case 'otlp-http':
        return destination.authorization == null
          ? []
          : [destination.authorization.secretRef.name];
      case 'kafka':
      case 'lake-firehose':
        return destination.sasl == null
          ? []
          : [destination.sasl.password.secretRef.name];
      case 'splunk-hec':
        return [destination.token.secretRef.name];
      default:
        return [];
    }
  });
  return new Set([...sourceReferences, ...destinationReferences]);
};
