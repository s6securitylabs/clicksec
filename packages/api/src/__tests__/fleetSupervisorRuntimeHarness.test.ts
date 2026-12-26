const mockExec = jest.fn();
jest.mock('node:util', () => ({
  ...jest.requireActual('node:util'),
  promisify: () => mockExec,
}));

import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  cleanFailedSupervisorCreate,
  redactSupervisorEnv,
} from '@/__tests__/fleetSupervisorEvidence';
import {
  runtimeConfigEvidence,
  supervisorHarness,
} from '@/__tests__/fleetSupervisorRuntimeHarness';

const fixtureFs = Object.freeze({ mkdtemp, readFile, readdir, rm, writeFile });

const withFailedCreateEnv = async (
  check: (envPath: string) => Promise<void>,
) => {
  const directory = await fixtureFs.mkdtemp(
    path.join(tmpdir(), 'clicksec-failed-create-cleanup-'),
  );
  const envPath = path.join(directory, 'supervisor.env');
  try {
    await fixtureFs.writeFile(envPath, 'OPAMP_AGENT_AUTH=fake-secret\n', {
      mode: 0o600,
    });
    await check(envPath);
    expect(await fixtureFs.readFile(envPath, 'utf8')).toBe(
      'OPAMP_AGENT_AUTH=[redacted]\n',
    );
  } finally {
    await fixtureFs.rm(directory, { recursive: true, force: true });
  }
};

describe('private supervisor credential evidence', () => {
  it('removes a labeled create-timeout orphan before redacting the env', async () => {
    await withFailedCreateEnv(async envPath => {
      const inspect = jest.fn(async (...args: string[]) => {
        if (args[0] === 'ps') return 'orphan-id';
        if (args[0] === 'inspect') return '/fixture-name|owned-project';
        if (args[0] === 'rm') return 'orphan-id';
        throw new Error('unexpected Docker fixture command');
      });
      await cleanFailedSupervisorCreate({
        docker: inspect,
        envPath,
        name: 'fixture-name',
        project: 'owned-project',
      });
      expect(inspect).toHaveBeenCalledWith('rm', '-f', 'orphan-id');
    });
  });

  it('refuses an unowned orphan and still redacts the env', async () => {
    await withFailedCreateEnv(async envPath => {
      const inspect = jest.fn(async (...args: string[]) => {
        if (args[0] === 'ps') return 'foreign-id';
        if (args[0] === 'inspect') return '/fixture-name|other-project';
        throw new Error('unexpected Docker fixture command');
      });
      await expect(
        cleanFailedSupervisorCreate({
          docker: inspect,
          envPath,
          name: 'fixture-name',
          project: 'owned-project',
        }),
      ).rejects.toThrow(
        'Runtime create failed and container cleanup unverified',
      );
      expect(inspect).not.toHaveBeenCalledWith('rm', '-f', 'foreign-id');
    });
  });

  it('reports an unavailable Docker listing after redacting the env', async () => {
    await withFailedCreateEnv(async envPath => {
      await expect(
        cleanFailedSupervisorCreate({
          docker: async () => {
            throw new Error('private Docker failure details');
          },
          envPath,
          name: 'fixture-name',
          project: 'owned-project',
        }),
      ).rejects.toThrow(
        'Runtime create failed and container cleanup unverified',
      );
    });
  });

  it('reports a failed redaction without exposing the file error', async () => {
    const directory = await fixtureFs.mkdtemp(
      path.join(tmpdir(), 'clicksec-redaction-failure-'),
    );
    try {
      await expect(
        cleanFailedSupervisorCreate({
          docker: async () => '',
          envPath: path.join(directory, 'missing.env'),
          name: 'fixture-name',
          project: 'owned-project',
        }),
      ).rejects.toThrow('Runtime create failed and env redaction failed');
    } finally {
      await fixtureFs.rm(directory, { recursive: true, force: true });
    }
  });

  it('removes the token while retaining nonsecret fixture settings', () => {
    const source =
      'OPAMP_SERVER_URL=http://gateway:4320\nOPAMP_AGENT_AUTH=private-test-token\nCLICKSEC_AGENT_ROLE=edge\n';
    const redacted = redactSupervisorEnv(source);
    expect(redacted).toContain('OPAMP_AGENT_AUTH=[redacted]');
    expect(redacted).toContain('CLICKSEC_AGENT_ROLE=edge');
    expect(redacted).not.toContain('private-test-token');
  });

  it('refuses an unexpected credential layout', () => {
    expect(() => redactSupervisorEnv('CLICKSEC_AGENT_ROLE=edge\n')).toThrow(
      'Unexpected runtime credential env',
    );
    expect(() =>
      redactSupervisorEnv('OPAMP_AGENT_AUTH=one\nOPAMP_AGENT_AUTH=two\n'),
    ).toThrow('Unexpected runtime credential env');
  });

  it('redacts the env if Docker create fails before container registration', async () => {
    const image = `sha256:${'a'.repeat(64)}`;
    const evidence = await fixtureFs.mkdtemp(
      path.join(tmpdir(), 'clicksec-supervisor-create-failure-'),
    );
    const previous = {
      image: process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE,
      network: process.env.CLICKSEC_SUPERVISOR_RUNTIME_NETWORK,
      project: process.env.CLICKSEC_SUPERVISOR_RUNTIME_PROJECT,
      evidence: process.env.CLICKSEC_SUPERVISOR_RUNTIME_EVIDENCE,
    };
    try {
      process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE = image;
      process.env.CLICKSEC_SUPERVISOR_RUNTIME_NETWORK = 'owned-network';
      process.env.CLICKSEC_SUPERVISOR_RUNTIME_PROJECT = 'owned-project';
      process.env.CLICKSEC_SUPERVISOR_RUNTIME_EVIDENCE = evidence;
      mockExec.mockImplementation(async (_command, args: string[]) => {
        if (args[0] === 'network')
          return {
            stdout: JSON.stringify([
              {
                Labels: { 'com.docker.compose.project': 'owned-project' },
                IPAM: { Config: [{ Gateway: '172.18.0.1' }] },
              },
            ]),
          };
        if (args[0] === 'image') return { stdout: image };
        if (args[0] === 'create')
          throw new Error('fixture Docker create failure');
        if (args[0] === 'ps') return { stdout: '' };
        throw new Error('Unexpected fixture command');
      });
      const harness = await supervisorHarness();
      await expect(
        harness.start(14320, 'private-create-failure-token', randomUUID()),
      ).rejects.toThrow('Runtime container creation failed');
      expect(mockExec.mock.calls.some(([, args]) => args[0] === 'ps')).toBe(
        true,
      );
      const entries = await fixtureFs.readdir(harness.directory);
      const envName = entries.find(name => name.endsWith('.env'));
      if (envName == null)
        throw new Error('Missing failed-create env evidence');
      const contents = await fixtureFs.readFile(
        path.join(harness.directory, envName),
        'utf8',
      );
      expect(contents).toContain('OPAMP_AGENT_AUTH=[redacted]');
      expect(contents).not.toContain('private-create-failure-token');
    } finally {
      if (previous.image == null)
        delete process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE;
      else process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE = previous.image;
      if (previous.network == null)
        delete process.env.CLICKSEC_SUPERVISOR_RUNTIME_NETWORK;
      else process.env.CLICKSEC_SUPERVISOR_RUNTIME_NETWORK = previous.network;
      if (previous.project == null)
        delete process.env.CLICKSEC_SUPERVISOR_RUNTIME_PROJECT;
      else process.env.CLICKSEC_SUPERVISOR_RUNTIME_PROJECT = previous.project;
      if (previous.evidence == null)
        delete process.env.CLICKSEC_SUPERVISOR_RUNTIME_EVIDENCE;
      else process.env.CLICKSEC_SUPERVISOR_RUNTIME_EVIDENCE = previous.evidence;
      await fixtureFs.rm(evidence, { recursive: true, force: true });
    }
  });
});

describe('private supervisor configuration evidence', () => {
  beforeEach(() => mockExec.mockReset());

  it.each(['read', 'parse'])(
    'does not expose configuration through a %s failure',
    async failure => {
      const secret = 'fixture-secret-must-not-appear';
      if (failure === 'read') mockExec.mockRejectedValueOnce(new Error(secret));
      else mockExec.mockResolvedValueOnce({ stdout: `secret: [${secret}` });
      const result = runtimeConfigEvidence('owned-container');
      await expect(result).rejects.toThrow(
        'Runtime configuration evidence unavailable',
      );
      await expect(result.catch(error => String(error))).resolves.not.toContain(
        secret,
      );
    },
  );

  it('hashes complete config while normalizing only the local port', async () => {
    const config = (port: number, setting: string) => ({
      stdout: JSON.stringify({
        extensions: {
          opamp: {
            server: { ws: { endpoint: `ws://127.0.0.1:${port}/v1/opamp` } },
          },
        },
        service: { setting },
      }),
    });
    mockExec
      .mockResolvedValueOnce(config(12001, 'original'))
      .mockResolvedValueOnce({ stdout: 'a'.repeat(64) + ' config' });
    const first = await runtimeConfigEvidence('owned-container');
    mockExec
      .mockResolvedValueOnce(config(12002, 'original'))
      .mockResolvedValueOnce({ stdout: 'a'.repeat(64) + ' config' });
    const second = await runtimeConfigEvidence('owned-container');
    expect(second.normalizedEffectiveHash).toBe(first.normalizedEffectiveHash);
    expect(second.remoteConfigFileHash).toBe(first.remoteConfigFileHash);
    mockExec
      .mockResolvedValueOnce(config(12002, 'changed'))
      .mockResolvedValueOnce({ stdout: 'b'.repeat(64) + ' config' });
    const changed = await runtimeConfigEvidence('owned-container');
    expect(changed.normalizedEffectiveHash).not.toBe(
      first.normalizedEffectiveHash,
    );
    expect(changed.remoteConfigFileHash).not.toBe(first.remoteConfigFileHash);
  });
});
