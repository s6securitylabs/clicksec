import { createRequire } from 'node:module';
import path from 'node:path';

import type canonicalize from 'canonicalize';

const MAX_CANONICAL_JSON_BYTES = 64 * 1024;
const MAX_CANONICAL_JSON_DEPTH = 32;

export type CanonicalJsonLimits = Readonly<{
  maxBytes?: number;
  maxDepth?: number;
}>;

type CanonicalJsonErrorCode =
  | 'canonicalization_failed'
  | 'depth_limit'
  | 'duplicate_name'
  | 'invalid_json'
  | 'invalid_unicode'
  | 'invalid_utf8'
  | 'nonfinite_number'
  | 'size_limit';

export class CanonicalJsonError extends Error {
  readonly code: CanonicalJsonErrorCode;

  constructor(code: CanonicalJsonErrorCode) {
    super(`CanonicalJsonError:${code}`);
    this.name = 'CanonicalJsonError';
    this.code = code;
  }
}

type Canonicalizer = typeof canonicalize;
type CanonicalizerLoader = () => Promise<Canonicalizer>;

// This package is ESM-only while the API emits CommonJS. Keeping the fixed
// specifier inside a native import expression prevents TypeScript/Jest from
// rewriting it to require(), and no caller-controlled text reaches Function.
const nativeCanonicalizerImport = new Function('return import("canonicalize")');
const nativeRequire = createRequire(__filename);
const requireCanonicalizer = (): unknown => {
  for (const modulesPath of nativeRequire.resolve.paths('canonicalize') ?? []) {
    const candidate = path.join(
      modulesPath,
      'canonicalize',
      'lib',
      'canonicalize.js',
    );
    try {
      return nativeRequire(candidate) as unknown;
    } catch {
      // Continue through Node's fixed module lookup paths.
    }
  }
  return undefined;
};
const loadCanonicalizer: CanonicalizerLoader = async () => {
  let imported: unknown;
  if (process.env.NODE_ENV === 'test') {
    // Jest's CommonJS VM omits the dynamic-import callback. Node 22 can load
    // this pinned, TLA-free ESM dependency synchronously by its fixed file.
    imported = requireCanonicalizer();
  } else {
    imported = await nativeCanonicalizerImport();
  }
  if (imported == null || typeof imported !== 'object') {
    throw new CanonicalJsonError('canonicalization_failed');
  }
  const moduleDefault: unknown = Object.getOwnPropertyDescriptor(
    imported,
    'default',
  )?.value;
  const candidate =
    typeof moduleDefault === 'function'
      ? moduleDefault
      : moduleDefault != null && typeof moduleDefault === 'object'
        ? Object.getOwnPropertyDescriptor(moduleDefault, 'default')?.value
        : undefined;
  if (typeof candidate !== 'function') {
    throw new CanonicalJsonError('canonicalization_failed');
  }
  return (input: unknown): string | undefined => {
    const output: unknown = Reflect.apply(candidate, undefined, [input]);
    if (output === undefined || typeof output === 'string') return output;
    throw new CanonicalJsonError('canonicalization_failed');
  };
};

class DuplicateAwareJsonScanner {
  private position = 0;

  constructor(
    private readonly source: string,
    private readonly maxDepth: number,
  ) {}

  scan(): void {
    this.skipWhitespace();
    this.scanValue(0);
    this.skipWhitespace();
    if (this.position !== this.source.length) this.invalid();
  }

  private scanValue(depth: number): void {
    const character = this.source[this.position];
    if (character === '{') return this.scanObject(depth);
    if (character === '[') return this.scanArray(depth);
    if (character === '"') {
      this.scanString();
      return;
    }
    if (character === 't') return this.scanLiteral('true');
    if (character === 'f') return this.scanLiteral('false');
    if (character === 'n') return this.scanLiteral('null');
    this.scanNumber();
  }

  private scanObject(depth: number): void {
    this.assertDepth(depth);
    this.position += 1;
    this.skipWhitespace();
    const names = new Set<string>();
    if (this.consume('}')) return;
    while (true) {
      if (this.source[this.position] !== '"') this.invalid();
      const name = this.scanString();
      if (names.has(name)) throw new CanonicalJsonError('duplicate_name');
      names.add(name);
      this.skipWhitespace();
      if (!this.consume(':')) this.invalid();
      this.skipWhitespace();
      this.scanValue(depth + 1);
      this.skipWhitespace();
      if (this.consume('}')) return;
      if (!this.consume(',')) this.invalid();
      this.skipWhitespace();
    }
  }

  private scanArray(depth: number): void {
    this.assertDepth(depth);
    this.position += 1;
    this.skipWhitespace();
    if (this.consume(']')) return;
    while (true) {
      this.scanValue(depth + 1);
      this.skipWhitespace();
      if (this.consume(']')) return;
      if (!this.consume(',')) this.invalid();
      this.skipWhitespace();
    }
  }

  private scanString(): string {
    const start = this.position;
    this.position += 1;
    while (this.position < this.source.length) {
      const code = this.source.charCodeAt(this.position);
      if (code === 0x22) {
        this.position += 1;
        try {
          const value: unknown = JSON.parse(
            this.source.slice(start, this.position),
          );
          if (typeof value !== 'string') this.invalid();
          return value;
        } catch {
          this.invalid();
        }
      }
      if (code <= 0x1f) this.invalid();
      if (code === 0x5c) {
        this.position += 1;
        const escape = this.source[this.position];
        if (escape === 'u') {
          const hex = this.source.slice(this.position + 1, this.position + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.invalid();
          this.position += 5;
          continue;
        }
        if (escape == null || !'"\\/bfnrt'.includes(escape)) this.invalid();
      }
      this.position += 1;
    }
    this.invalid();
  }

  private scanNumber(): void {
    const start = this.position;
    this.consume('-');
    if (this.consume('0')) {
      if (this.isDigit(this.source[this.position])) this.invalid();
    } else {
      if (!this.isDigitOneToNine(this.source[this.position])) this.invalid();
      this.position += 1;
      while (this.isDigit(this.source[this.position])) this.position += 1;
    }
    if (this.consume('.')) {
      if (!this.isDigit(this.source[this.position])) this.invalid();
      while (this.isDigit(this.source[this.position])) this.position += 1;
    }
    const exponent = this.source[this.position];
    if (exponent === 'e' || exponent === 'E') {
      this.position += 1;
      if (
        this.source[this.position] === '+' ||
        this.source[this.position] === '-'
      ) {
        this.position += 1;
      }
      if (!this.isDigit(this.source[this.position])) this.invalid();
      while (this.isDigit(this.source[this.position])) this.position += 1;
    }
    if (!Number.isFinite(Number(this.source.slice(start, this.position)))) {
      throw new CanonicalJsonError('nonfinite_number');
    }
  }

  private isDigit(character: string | undefined): boolean {
    return character != null && character >= '0' && character <= '9';
  }

  private isDigitOneToNine(character: string | undefined): boolean {
    return character != null && character >= '1' && character <= '9';
  }

  private scanLiteral(literal: string): void {
    if (!this.source.startsWith(literal, this.position)) this.invalid();
    this.position += literal.length;
  }

  private assertDepth(depth: number): void {
    if (depth >= this.maxDepth) {
      throw new CanonicalJsonError('depth_limit');
    }
  }

  private skipWhitespace(): void {
    while (' \n\r\t'.includes(this.source[this.position] ?? '\0')) {
      this.position += 1;
    }
  }

  private consume(character: string): boolean {
    if (this.source[this.position] !== character) return false;
    this.position += 1;
    return true;
  }

  private invalid(): never {
    throw new CanonicalJsonError('invalid_json');
  }
}

const hasLoneSurrogate = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
};

const assertIJsonValue = (value: unknown): void => {
  if (typeof value === 'string') {
    if (hasLoneSurrogate(value))
      throw new CanonicalJsonError('invalid_unicode');
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new CanonicalJsonError('nonfinite_number');
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(assertIJsonValue);
    return;
  }
  if (value != null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (hasLoneSurrogate(key)) {
        throw new CanonicalJsonError('invalid_unicode');
      }
      assertIJsonValue(child);
    }
  }
};

const preflight = (raw: Buffer, limits: CanonicalJsonLimits): unknown => {
  const maxBytes = limits.maxBytes ?? MAX_CANONICAL_JSON_BYTES;
  const maxDepth = limits.maxDepth ?? MAX_CANONICAL_JSON_DEPTH;
  if (raw.byteLength > maxBytes) {
    throw new CanonicalJsonError('size_limit');
  }
  if (raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    throw new CanonicalJsonError('invalid_utf8');
  }
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new CanonicalJsonError('invalid_utf8');
  }
  new DuplicateAwareJsonScanner(source, maxDepth).scan();
  let value: unknown;
  try {
    value = JSON.parse(source) as unknown;
  } catch {
    throw new CanonicalJsonError('invalid_json');
  }
  assertIJsonValue(value);
  return value;
};

export const canonicalizePipelineJson = async (
  raw: Buffer,
  loader: CanonicalizerLoader = loadCanonicalizer,
  limits: CanonicalJsonLimits = {},
): Promise<Buffer> => {
  const value = preflight(raw, limits);
  try {
    const canonicalize = await loader();
    const output = canonicalize(value);
    if (output == null) throw new CanonicalJsonError('canonicalization_failed');
    return Buffer.from(output, 'utf8');
  } catch (error) {
    if (error instanceof CanonicalJsonError) throw error;
    throw new CanonicalJsonError('canonicalization_failed');
  }
};
