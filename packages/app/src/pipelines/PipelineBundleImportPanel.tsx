import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Code, NumberInput, Stack, Text } from '@mantine/core';

import type {
  PipelineImportDryRun,
  PipelineImportReceipt,
  PipelineImportRequest,
  PipelineUiError,
} from './types';
import { defaultPreviewRequest } from './types';

type Props = {
  expectedVersion: number;
  onDryRun: (input: PipelineImportRequest) => Promise<PipelineImportDryRun>;
  onImport: (input: PipelineImportRequest) => Promise<PipelineImportReceipt>;
};

const uiError = (error: unknown): PipelineUiError => {
  if (error != null && typeof error === 'object') {
    const value = error as Partial<PipelineUiError>;
    return {
      status: value.status,
      code: value.code,
      message: value.message ?? 'Bundle is not admitted',
    };
  }
  return { message: 'Bundle is not admitted' };
};

const readOpaqueFile = (file: File) =>
  new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(reader.error ?? new Error('Upload read failed'));
    reader.onload = () => {
      if (!(reader.result instanceof ArrayBuffer)) {
        reject(new Error('Upload did not produce opaque bytes'));
        return;
      }
      resolve(new Uint8Array(reader.result));
    };
    reader.readAsArrayBuffer(file);
  });

export default function PipelineBundleImportPanel({
  expectedVersion: initialVersion,
  onDryRun,
  onImport,
}: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [expectedVersion, setExpectedVersion] = useState(initialVersion);
  const [dryRun, setDryRun] = useState<PipelineImportDryRun | null>(null);
  const [receipt, setReceipt] = useState<PipelineImportReceipt | null>(null);
  const [repeated, setRepeated] = useState(false);
  const [error, setError] = useState<PipelineUiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [hasApproval, setHasApproval] = useState(false);
  const approvedInputRef = useRef<PipelineImportRequest | null>(null);
  const admissionGenerationRef = useRef(0);

  const clearAdmission = () => {
    admissionGenerationRef.current += 1;
    approvedInputRef.current?.bytes.fill(0);
    approvedInputRef.current = null;
    setHasApproval(false);
    setDryRun(null);
    setReceipt(null);
    setRepeated(false);
    setError(null);
  };

  useEffect(() => {
    setExpectedVersion(initialVersion);
    clearAdmission();
  }, [initialVersion]);

  useEffect(
    () => () => {
      approvedInputRef.current?.bytes.fill(0);
    },
    [],
  );

  const dryRunRequest = async (): Promise<PipelineImportRequest | null> =>
    file == null
      ? null
      : {
          bytes: await readOpaqueFile(file),
          expectedVersion,
          preview: defaultPreviewRequest(),
        };

  const runDry = async () => {
    clearAdmission();
    const generation = admissionGenerationRef.current;
    const input = await dryRunRequest();
    if (input == null) return;
    setBusy(true);
    try {
      const result = await onDryRun(input);
      if (generation === admissionGenerationRef.current) {
        approvedInputRef.current = {
          ...input,
          bytes: input.bytes.slice(),
          preview: structuredClone(input.preview),
        };
        setDryRun(result);
        setHasApproval(true);
      }
    } catch (failure) {
      if (generation === admissionGenerationRef.current) {
        setError(uiError(failure));
      }
    } finally {
      input.bytes.fill(0);
      setBusy(false);
    }
  };

  const apply = async () => {
    if (approvedInputRef.current == null || dryRun == null) return;
    const generation = admissionGenerationRef.current;
    const input: PipelineImportRequest = {
      ...approvedInputRef.current,
      bytes: approvedInputRef.current.bytes.slice(),
      preview: structuredClone(approvedInputRef.current.preview),
    };
    setBusy(true);
    setError(null);
    try {
      const imported = await onImport(input);
      if (generation === admissionGenerationRef.current) {
        setRepeated(receipt?.id === imported.id);
        setReceipt(imported);
      }
    } catch (failure) {
      if (generation === admissionGenerationRef.current) {
        setError(uiError(failure));
      }
    } finally {
      input.bytes.fill(0);
      setBusy(false);
    }
  };

  const reset = () => {
    setFile(null);
    clearAdmission();
  };

  return (
    <section aria-labelledby="bundle-import-title">
      <Text component="h2" id="bundle-import-title" fw={600}>
        Import at target deployment
      </Text>
      <Text size="xs" c="var(--color-text-muted)" mb="sm">
        Upload is opaque. Signature, signer trust, recipient, expiry, replay,
        schema, compiler, preview, and transaction admission run only on the
        server.
      </Text>
      <Stack gap="xs">
        <label>
          <Text size="sm" fw={500}>
            Opaque promotion bundle
          </Text>
          <input
            type="file"
            aria-label="Opaque promotion bundle"
            onChange={event => {
              const selected = event.currentTarget.files?.[0] ?? null;
              clearAdmission();
              setFile(selected);
              event.currentTarget.value = '';
            }}
          />
        </label>
        <NumberInput
          label="Expected target pipeline version"
          description="Use 0 for a new target pipeline."
          min={0}
          allowDecimal={false}
          value={expectedVersion}
          onChange={value => {
            clearAdmission();
            setExpectedVersion(Number(value) || 0);
          }}
        />
        <Button
          variant="secondary"
          disabled={file == null}
          loading={busy}
          onClick={runDry}
        >
          Dry run import
        </Button>
        {error != null && (
          <Alert
            variant="danger"
            title="Import rejected"
            role="alert"
            aria-label="Import rejected"
          >
            {error.code ?? `HTTP ${error.status ?? 'error'}`}:{' '}
            {error.message.replace(/\.$/, '')}. No pipeline, history, secret, or
            receipt mutation was accepted.
          </Alert>
        )}
        {dryRun?.status === 'ready' && (
          <Alert variant="success" title="Admission ready" role="status">
            <Stack gap="xs">
              <Text size="xs">Bundle digest</Text>
              <Code>{dryRun.bundleDigest}</Code>
              <Text size="xs">Pipeline hash</Text>
              <Code>{dryRun.pipelineHash}</Code>
              <Text size="xs">
                Dry-run preview: kept {dryRun.preview.summary.kept}, dropped{' '}
                {dryRun.preview.summary.dropped}, Collector{' '}
                {dryRun.preview.collectorVersion}
              </Text>
              <Text size="xs">
                Approval is bound to these exact bundle bytes, preview inputs,
                and target version {approvedInputRef.current?.expectedVersion}.
              </Text>
            </Stack>
          </Alert>
        )}
        {dryRun?.status === 'already-imported' && (
          <Alert variant="info" title="Already imported" role="status">
            Exact bundle digest matches receipt {dryRun.receipt.id}.
          </Alert>
        )}
        <Button
          variant="primary"
          disabled={!hasApproval}
          loading={busy}
          onClick={apply}
        >
          {receipt == null ? 'Apply import' : 'Apply import again'}
        </Button>
        {receipt != null && (
          <Alert variant="success" title="Import applied" role="status">
            <Stack gap="xs">
              <Text>
                Imported as pipeline version {receipt.pipelineVersion}
              </Text>
              <Text size="xs">
                Source deployment: {receipt.sourceDeploymentId}
              </Text>
              <Text size="xs">
                Source signer fingerprint: {receipt.signerFingerprint}
              </Text>
              <Text size="xs">
                Target deployment: {receipt.targetDeploymentId}
              </Text>
              {repeated && <Text>Exact repeat is idempotent</Text>}
            </Stack>
          </Alert>
        )}
        {(dryRun != null || error != null) && (
          <Button variant="subtle" onClick={reset}>
            Dry run another bundle
          </Button>
        )}
      </Stack>
    </section>
  );
}
