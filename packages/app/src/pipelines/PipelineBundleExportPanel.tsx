import { useState } from 'react';
import {
  Alert,
  Button,
  Group,
  Select,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';

import type {
  Pipeline,
  PipelineExportRequest,
  PipelineTrustRequest,
} from './types';

type Props = {
  pipeline: Pipeline;
  onRegisterTrust: (input: PipelineTrustRequest) => Promise<unknown>;
  onExport: (
    id: string,
    version: number,
    input: PipelineExportRequest,
  ) => Promise<{ bytes: Uint8Array; filename: string }>;
};

const copy = (value: string) => navigator.clipboard?.writeText(value);

export default function PipelineBundleExportPanel({
  pipeline,
  onRegisterTrust,
  onExport,
}: Props) {
  const [trust, setTrust] = useState<PipelineTrustRequest>({
    sourceDeploymentId: '',
    signerKeyId: '',
    signerFingerprint: '',
    signerPublicKey: '',
    state: 'active',
  });
  const [targetDeploymentId, setTargetDeploymentId] = useState('');
  const [targetRecipient, setTargetRecipient] = useState('');
  const [targetFingerprint, setTargetFingerprint] = useState('');
  const [status, setStatus] = useState<'idle' | 'trust' | 'export' | 'error'>(
    'idle',
  );

  const register = async () => {
    setStatus('idle');
    try {
      await onRegisterTrust(trust);
      setStatus('trust');
    } catch {
      setStatus('error');
    }
  };

  const exportBundle = async () => {
    setStatus('idle');
    try {
      const exported = await onExport(pipeline.id, pipeline.version, {
        version: 1,
        targetDeploymentId,
        targetRecipient,
        targetRecipientFingerprint: targetFingerprint,
        managedSecretBindings: [],
      });
      const opaqueBuffer = new ArrayBuffer(exported.bytes.byteLength);
      new Uint8Array(opaqueBuffer).set(exported.bytes);
      const blob = new Blob([opaqueBuffer], {
        type: 'application/vnd.clicksec.pipeline-bundle+json; version=1',
      });
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = href;
      anchor.download = exported.filename;
      anchor.click();
      URL.revokeObjectURL(href);
      setStatus('export');
    } catch {
      setStatus('error');
    }
  };

  return (
    <Stack gap="md">
      <section aria-labelledby="source-signer-title">
        <Text component="h2" id="source-signer-title" fw={600}>
          Source signer trust
        </Text>
        <Text size="xs" c="var(--color-text-muted)" mb="sm">
          This is the source deployment signing identity, not the target
          recipient.
        </Text>
        <Stack gap="xs">
          <TextInput
            label="Source deployment ID"
            value={trust.sourceDeploymentId}
            onChange={event =>
              setTrust({
                ...trust,
                sourceDeploymentId: event.currentTarget.value,
              })
            }
          />
          <TextInput
            label="Source signer key ID"
            value={trust.signerKeyId}
            onChange={event =>
              setTrust({ ...trust, signerKeyId: event.currentTarget.value })
            }
          />
          <Group grow align="flex-end">
            <TextInput
              label="Source signer fingerprint"
              value={trust.signerFingerprint}
              onChange={event =>
                setTrust({
                  ...trust,
                  signerFingerprint: event.currentTarget.value,
                })
              }
            />
            <Button
              variant="secondary"
              aria-label="Copy source signer fingerprint"
              onClick={() => copy(trust.signerFingerprint)}
            >
              Copy
            </Button>
          </Group>
          <TextInput
            label="Source signer public key"
            value={trust.signerPublicKey}
            onChange={event =>
              setTrust({ ...trust, signerPublicKey: event.currentTarget.value })
            }
          />
          <Select
            label="Signer trust state"
            data={['active', 'retired', 'revoked']}
            value={trust.state}
            allowDeselect={false}
            onChange={value =>
              value != null &&
              setTrust({
                ...trust,
                state: value as PipelineTrustRequest['state'],
              })
            }
          />
          <Button variant="secondary" onClick={register}>
            Register signer trust
          </Button>
        </Stack>
      </section>
      <section aria-labelledby="target-recipient-title">
        <Text component="h2" id="target-recipient-title" fw={600}>
          Target recipient
        </Text>
        <Text size="xs" c="var(--color-text-muted)" mb="sm">
          Confirm deployment B and its public age recipient. Bundle expiry: 15
          minutes, assigned by the server.
        </Text>
        <Stack gap="xs">
          <TextInput
            label="Target deployment ID"
            value={targetDeploymentId}
            onChange={event => setTargetDeploymentId(event.currentTarget.value)}
          />
          <TextInput
            label="Target age recipient"
            value={targetRecipient}
            onChange={event => setTargetRecipient(event.currentTarget.value)}
          />
          <Group grow align="flex-end">
            <TextInput
              label="Target recipient fingerprint"
              value={targetFingerprint}
              onChange={event =>
                setTargetFingerprint(event.currentTarget.value)
              }
            />
            <Button
              variant="secondary"
              aria-label="Copy target recipient fingerprint"
              onClick={() => copy(targetFingerprint)}
            >
              Copy
            </Button>
          </Group>
          <Button variant="primary" onClick={exportBundle}>
            Export bundle
          </Button>
        </Stack>
      </section>
      {status === 'trust' && (
        <Alert
          variant="success"
          title="Signer trust registered"
          role="status"
        />
      )}
      {status === 'export' && (
        <Alert variant="success" title="Opaque bundle downloaded" role="status">
          The browser transferred bytes without inspecting the bundle.
        </Alert>
      )}
      {status === 'error' && (
        <Alert variant="danger" title="Promotion action failed" role="alert">
          Review the bounded server response and identity labels before
          retrying.
        </Alert>
      )}
    </Stack>
  );
}
