import {
  encodeServerToAgent,
  serverCapabilities,
  ServerToAgent,
} from '@/opamp/utils/protobuf';

describe('OpAMP connection-settings boundary', () => {
  it('does not advertise the disabled product offer path', () => {
    expect((serverCapabilities & 0x20) === 0).toBe(true);
  });

  it('keeps client-chain and server-trust CAs in distinct protobuf fields', () => {
    const encoded = encodeServerToAgent({
      connectionSettings: {
        opamp: {
          destinationEndpoint: 'wss://opamp.example.test/v1/opamp',
          certificate: {
            cert: Buffer.from('client-cert'),
            privateKey: Buffer.from('client-key'),
            caCert: Buffer.from('client-chain-ca'),
          },
          tls: {
            caPemContents: 'server-trust-ca',
            insecureSkipVerify: false,
          },
        },
      },
    });
    const decoded = ServerToAgent.toObject(ServerToAgent.decode(encoded));

    expect(
      Buffer.from(decoded.connectionSettings.opamp.certificate.caCert).equals(
        Buffer.from('client-chain-ca'),
      ),
    ).toBe(true);
    expect(
      decoded.connectionSettings.opamp.tls.caPemContents === 'server-trust-ca',
    ).toBe(true);
    expect(decoded.connectionSettings.opamp.tls.insecureSkipVerify).toBe(false);
  });
});
