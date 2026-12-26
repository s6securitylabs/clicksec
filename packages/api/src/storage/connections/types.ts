import type mongoose from 'mongoose';

import type { IConnection } from '@/models/connection';

/** How to reach a ClickHouse or Prometheus server. Never holds a password. */
export type Connection = Omit<
  IConnection,
  'team' | 'password' | 'passwordSecret' | 'credentialRevision'
> & {
  team: string;
  createdAt?: Date;
  updatedAt?: Date;
};

/** What a caller may choose when it stores a connection. */
export type ConnectionValues = Omit<
  Connection,
  '_id' | 'id' | '__v' | 'team' | 'createdAt' | 'updatedAt'
>;

/** Points at the stored secret that holds the password. */
export interface PasswordReference {
  passwordSecret: mongoose.Types.ObjectId;
  /** One more than the last one, each time the password changes. */
  credentialRevision: number;
}

/**
 * What is stored about the password, as it was found. Check it before use, and
 * never send or log it.
 */
export interface StoredCredential {
  /** Older connections hold the password itself. */
  password?: string;
  passwordSecret?: unknown;
  credentialRevision?: unknown;
  /** A field held something that cannot be read. */
  malformed: boolean;
}

export interface ConnectionWithCredential {
  connection: Connection;
  credential: StoredCredential;
}
