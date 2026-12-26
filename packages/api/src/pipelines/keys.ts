import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
} from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

// Centralize filesystem access after the keystore boundary has constrained
// paths to its deployment-owned root and schema-validated filenames.
const keyStoreFs = Object.freeze({
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
});

export type GeneratedAgeIdentity = {
  identity: Buffer;
  recipient: string;
};

type KeyState = 'pending' | 'active' | 'retired' | 'revoked';

const KeyRecordSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['recipient', 'signer']),
  fingerprint: z.string().min(1),
  state: z.enum(['pending', 'active', 'retired', 'revoked']),
  createdAt: z.string().datetime(),
  retiredAt: z.string().datetime().optional(),
  revokedAt: z.string().datetime().optional(),
  privateFile: z.string().regex(/^[a-f0-9-]+\.key$/),
  publicFile: z.string().regex(/^[a-f0-9-]+\.pub$/),
});

const ManifestSchema = z.object({
  version: z.literal(1),
  keys: z.array(KeyRecordSchema),
});

type KeyRecord = z.infer<typeof KeyRecordSchema>;
type Manifest = z.infer<typeof ManifestSchema>;

export type PublicKeyMetadata = Omit<
  KeyRecord,
  'privateFile' | 'publicFile'
> & { referenceCount: number };

export type LocalKeyHandle = KeyRecord & {
  privatePath: string;
  publicPath: string;
};

type KeyStoreOptions = {
  rootDir: string;
  generateAgeIdentity: () => Promise<GeneratedAgeIdentity>;
  now?: () => Date;
};

export class KeyStillReferencedError extends Error {
  constructor() {
    super('KeyStillReferencedError');
    this.name = 'KeyStillReferencedError';
  }
}

export class KeyLifecycleError extends Error {
  constructor() {
    super('KeyLifecycleError');
    this.name = 'KeyLifecycleError';
  }
}

const fingerprintPipelinePublicKey = (publicBytes: Buffer | string) =>
  `sha256:${createHash('sha256').update(publicBytes).digest('base64url')}`;

const atomicWrite = async (
  destination: string,
  value: Buffer | string,
  mode: number,
) => {
  const temporary = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    await keyStoreFs.writeFile(temporary, value, { flag: 'wx', mode });
    await keyStoreFs.chmod(temporary, mode);
    await keyStoreFs.rename(temporary, destination);
    await keyStoreFs.chmod(destination, mode);
  } catch (error) {
    await keyStoreFs.unlink(temporary).catch(() => undefined);
    throw error;
  }
};

export class LocalPipelineKeyStore {
  private readonly rootDir: string;
  private readonly manifestPath: string;
  private readonly generateAgeIdentity: () => Promise<GeneratedAgeIdentity>;
  private readonly now: () => Date;
  private manifest: Manifest | undefined;

  constructor(options: KeyStoreOptions) {
    this.rootDir = options.rootDir;
    this.manifestPath = path.join(options.rootDir, 'manifest.json');
    this.generateAgeIdentity = options.generateAgeIdentity;
    this.now = options.now ?? (() => new Date());
  }

  async initialize(): Promise<void> {
    await keyStoreFs.mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    await keyStoreFs.chmod(this.rootDir, 0o700);
    try {
      this.manifest = ManifestSchema.parse(
        JSON.parse(await keyStoreFs.readFile(this.manifestPath, 'utf8')),
      );
      return;
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      ) {
        throw error;
      }
    }

    const recipient = await this.createRecipient('active');
    const signer = await this.createSigner('active');
    this.manifest = { version: 1, keys: [recipient, signer] };
    await this.writeManifest();
  }

  // Operator previews must never create a keystore or repair its permissions.
  async loadExistingReadOnly(): Promise<void> {
    const root = await keyStoreFs.lstat(this.rootDir);
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      (root.mode & 0o777) !== 0o700
    ) {
      throw new KeyLifecycleError();
    }
    await this.assertExistingFile(
      this.manifestPath,
      root.uid,
      0o600,
      512 * 1024,
    );
    const manifest = ManifestSchema.parse(
      JSON.parse(await keyStoreFs.readFile(this.manifestPath, 'utf8')),
    );
    const ids = new Set(manifest.keys.map(key => key.id));
    if (
      manifest.keys.length > 2048 ||
      ids.size !== manifest.keys.length ||
      new Set(manifest.keys.map(key => key.privateFile)).size !==
        manifest.keys.length ||
      new Set(manifest.keys.map(key => key.publicFile)).size !==
        manifest.keys.length ||
      ['recipient', 'signer'].some(
        kind =>
          manifest.keys.filter(
            key => key.kind === kind && key.state === 'active',
          ).length !== 1 ||
          manifest.keys.filter(
            key => key.kind === kind && key.state === 'pending',
          ).length > 1,
      )
    ) {
      throw new KeyLifecycleError();
    }
    for (const key of manifest.keys) {
      await this.assertExistingFile(
        path.join(this.rootDir, key.privateFile),
        root.uid,
        0o600,
        64 * 1024,
      );
      await this.assertExistingFile(
        path.join(this.rootDir, key.publicFile),
        root.uid,
        0o644,
        4096,
      );
    }
    this.manifest = manifest;
  }

  async readRecipientPublicFingerprint(id: string): Promise<string> {
    const key = await this.getKey(id);
    if (key.kind !== 'recipient') throw new KeyLifecycleError();
    const root = await keyStoreFs.lstat(this.rootDir);
    await this.assertExistingFile(key.privatePath, root.uid, 0o600, 64 * 1024);
    await this.assertExistingFile(key.publicPath, root.uid, 0o644, 4096);
    const publicBytes = await keyStoreFs.readFile(key.publicPath);
    try {
      if (publicBytes.byteLength > 4096) throw new KeyLifecycleError();
      const fingerprint = fingerprintPipelinePublicKey(
        publicBytes.toString('utf8').trim(),
      );
      if (fingerprint !== key.fingerprint) throw new KeyLifecycleError();
      return fingerprint;
    } finally {
      publicBytes.fill(0);
    }
  }

  private async assertExistingFile(
    file: string,
    owner: number,
    mode: number,
    maximumBytes: number,
  ): Promise<void> {
    const status = await keyStoreFs.lstat(file);
    if (
      !status.isFile() ||
      status.isSymbolicLink() ||
      status.nlink !== 1 ||
      status.uid !== owner ||
      (status.mode & 0o777) !== mode ||
      status.size > maximumBytes
    ) {
      throw new KeyLifecycleError();
    }
  }

  async listPublicMetadata(
    referenceCounts: ReadonlyMap<string, number>,
  ): Promise<PublicKeyMetadata[]> {
    return this.requireManifest().keys.map(
      ({ privateFile: _private, publicFile: _public, ...key }) => ({
        ...key,
        referenceCount: referenceCounts.get(key.id) ?? 0,
      }),
    );
  }

  async getActiveRecipient(): Promise<LocalKeyHandle> {
    const key = this.requireManifest().keys.find(
      candidate =>
        candidate.kind === 'recipient' && candidate.state === 'active',
    );
    if (key == null) throw new KeyLifecycleError();
    return this.resolveHandle(key);
  }

  async readActiveRecipientPublicKey(id: string): Promise<string> {
    const recipient = await this.getActiveRecipient();
    if (recipient.id !== id) throw new KeyLifecycleError();
    return (await keyStoreFs.readFile(recipient.publicPath, 'utf8')).trim();
  }

  async getActiveSigner(): Promise<LocalKeyHandle> {
    const key = this.requireManifest().keys.find(
      candidate => candidate.kind === 'signer' && candidate.state === 'active',
    );
    if (key == null) throw new KeyLifecycleError();
    return this.resolveHandle(key);
  }

  async readActiveSignerPublicKey(id: string): Promise<Buffer> {
    const signer = await this.getActiveSigner();
    if (signer.id !== id) throw new KeyLifecycleError();
    return keyStoreFs.readFile(signer.publicPath);
  }

  async signWithActiveSigner(id: string, input: Buffer): Promise<Buffer> {
    const signer = await this.getActiveSigner();
    if (signer.id !== id) throw new KeyLifecycleError();
    const privateBytes = await keyStoreFs.readFile(signer.privatePath);
    try {
      const privateKey = createPrivateKey({
        key: privateBytes,
        format: 'der',
        type: 'pkcs8',
      });
      return sign(null, input, privateKey);
    } finally {
      privateBytes.fill(0);
    }
  }

  async getPendingRecipient(): Promise<LocalKeyHandle | null> {
    const key = this.requireManifest().keys.find(
      candidate =>
        candidate.kind === 'recipient' && candidate.state === 'pending',
    );
    return key == null ? null : this.resolveHandle(key);
  }

  async getPendingSigner(): Promise<LocalKeyHandle | null> {
    const key = this.requireManifest().keys.find(
      candidate => candidate.kind === 'signer' && candidate.state === 'pending',
    );
    return key == null ? null : this.resolveHandle(key);
  }

  async getKey(id: string): Promise<LocalKeyHandle> {
    const key = this.requireManifest().keys.find(
      candidate => candidate.id === id,
    );
    if (key == null) throw new KeyLifecycleError();
    return this.resolveHandle(key);
  }

  async stageRecipient(): Promise<LocalKeyHandle> {
    if (await this.getPendingRecipient()) throw new KeyLifecycleError();
    const key = await this.createRecipient('pending');
    this.requireManifest().keys.push(key);
    await this.writeManifest();
    return this.resolveHandle(key);
  }

  async stageSigner(): Promise<LocalKeyHandle> {
    if (await this.getPendingSigner()) throw new KeyLifecycleError();
    const key = await this.createSigner('pending');
    this.requireManifest().keys.push(key);
    await this.writeManifest();
    return this.resolveHandle(key);
  }

  async activateSigner(id: string): Promise<void> {
    const manifest = this.requireManifest();
    const pending = manifest.keys.find(key => key.id === id);
    if (
      pending == null ||
      pending.kind !== 'signer' ||
      pending.state !== 'pending'
    ) {
      throw new KeyLifecycleError();
    }
    const publicBytes = await keyStoreFs.readFile(
      path.join(this.rootDir, pending.publicFile),
    );
    const privateBytes = await keyStoreFs.readFile(
      path.join(this.rootDir, pending.privateFile),
    );
    try {
      const challenge = Buffer.from('clicksec promotion signer activation');
      if (
        fingerprintPipelinePublicKey(publicBytes) !== pending.fingerprint ||
        !verify(
          null,
          challenge,
          createPublicKey({ key: publicBytes, format: 'der', type: 'spki' }),
          sign(
            null,
            challenge,
            createPrivateKey({
              key: privateBytes,
              format: 'der',
              type: 'pkcs8',
            }),
          ),
        )
      ) {
        throw new KeyLifecycleError();
      }
    } catch {
      throw new KeyLifecycleError();
    } finally {
      privateBytes.fill(0);
      publicBytes.fill(0);
    }
    const timestamp = this.now().toISOString();
    for (const key of manifest.keys) {
      if (key.kind === 'signer' && key.state === 'active') {
        key.state = 'retired';
        key.retiredAt = timestamp;
      }
    }
    pending.state = 'active';
    await this.writeManifest();
  }

  async activateRecipient(id: string): Promise<void> {
    const manifest = this.requireManifest();
    const pending = manifest.keys.find(key => key.id === id);
    if (
      pending == null ||
      pending.kind !== 'recipient' ||
      pending.state !== 'pending'
    ) {
      throw new KeyLifecycleError();
    }
    const timestamp = this.now().toISOString();
    for (const key of manifest.keys) {
      if (key.kind === 'recipient' && key.state === 'active') {
        key.state = 'retired';
        key.retiredAt = timestamp;
      }
    }
    pending.state = 'active';
    await this.writeManifest();
  }

  async revokeRecipient(id: string, referenceCount: number): Promise<void> {
    if (referenceCount !== 0) throw new KeyStillReferencedError();
    const key = this.requireManifest().keys.find(
      candidate => candidate.id === id,
    );
    if (key == null || key.kind !== 'recipient' || key.state !== 'retired') {
      throw new KeyLifecycleError();
    }
    key.state = 'revoked';
    key.revokedAt = this.now().toISOString();
    await this.writeManifest();
  }

  async destroyRecipient(id: string, referenceCount: number): Promise<void> {
    if (referenceCount !== 0) throw new KeyStillReferencedError();
    const manifest = this.requireManifest();
    const index = manifest.keys.findIndex(key => key.id === id);
    const key = index < 0 ? undefined : manifest.keys.at(index);
    if (key == null || key.kind !== 'recipient' || key.state !== 'revoked') {
      throw new KeyLifecycleError();
    }
    await Promise.all([
      keyStoreFs.unlink(path.join(this.rootDir, key.privateFile)),
      keyStoreFs.unlink(path.join(this.rootDir, key.publicFile)),
    ]);
    manifest.keys.splice(index, 1);
    await this.writeManifest();
  }

  private requireManifest(): Manifest {
    if (this.manifest == null) throw new KeyLifecycleError();
    return this.manifest;
  }

  private resolveHandle(key: KeyRecord): LocalKeyHandle {
    return {
      ...key,
      privatePath: path.join(this.rootDir, key.privateFile),
      publicPath: path.join(this.rootDir, key.publicFile),
    };
  }

  private async createRecipient(state: KeyState): Promise<KeyRecord> {
    const generated = await this.generateAgeIdentity();
    const id = randomUUID();
    const privateFile = `${id}.key`;
    const publicFile = `${id}.pub`;
    try {
      await atomicWrite(
        path.join(this.rootDir, privateFile),
        generated.identity,
        0o600,
      );
      await atomicWrite(
        path.join(this.rootDir, publicFile),
        `${generated.recipient}\n`,
        0o644,
      );
    } finally {
      generated.identity.fill(0);
    }
    return {
      id,
      kind: 'recipient',
      fingerprint: fingerprintPipelinePublicKey(generated.recipient),
      state,
      createdAt: this.now().toISOString(),
      privateFile,
      publicFile,
    };
  }

  private async createSigner(state: KeyState): Promise<KeyRecord> {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privateBytes = privateKey.export({ format: 'der', type: 'pkcs8' });
    const publicBytes = publicKey.export({ format: 'der', type: 'spki' });
    const id = randomUUID();
    const privateFile = `${id}.key`;
    const publicFile = `${id}.pub`;
    try {
      await atomicWrite(
        path.join(this.rootDir, privateFile),
        privateBytes,
        0o600,
      );
      await atomicWrite(
        path.join(this.rootDir, publicFile),
        publicBytes,
        0o644,
      );
    } finally {
      privateBytes.fill(0);
    }
    return {
      id,
      kind: 'signer',
      fingerprint: fingerprintPipelinePublicKey(publicBytes),
      state,
      createdAt: this.now().toISOString(),
      privateFile,
      publicFile,
    };
  }

  private async writeManifest(): Promise<void> {
    const manifest = this.requireManifest();
    await atomicWrite(
      this.manifestPath,
      `${JSON.stringify(ManifestSchema.parse(manifest))}\n`,
      0o600,
    );
  }
}
