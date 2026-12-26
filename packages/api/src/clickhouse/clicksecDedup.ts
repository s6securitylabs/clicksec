import { createHash } from 'node:crypto';

import {
  type ClickSecDedupClient,
  ClickSecDedupStorage,
} from '@/clickhouse/clicksecDedupStorage';
import type {
  DedupInputRow,
  StoredDedupRow,
} from '@/clickhouse/clicksecDedupTypes';

export type { DedupInputRow } from '@/clickhouse/clicksecDedupTypes';

export class ClickSecDedupCollisionError extends Error {
  constructor() {
    super('Event identity collision quarantined; activation stopped');
    this.name = 'ClickSecDedupCollisionError';
  }
}

const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');

export class ClickSecDedupCoordinator {
  private readonly storage: ClickSecDedupStorage;
  private version = 0;
  readonly names: ClickSecDedupStorage['names'];

  constructor(options: {
    client: ClickSecDedupClient;
    database: string;
    runId: string;
  }) {
    this.storage = new ClickSecDedupStorage(options);
    this.names = this.storage.names;
  }

  initialize() {
    return this.storage.initialize();
  }

  private legacyId(row: DedupInputRow) {
    return digest(
      `clicksec.legacy-id.v1\0${this.storage.database}\0${this.names.prior}\0${row.teamId}\0${row.locator}`,
    );
  }

  private stored(row: DedupInputRow, cohortId = ''): StoredDedupRow {
    this.version += 1;
    return {
      Locator: row.locator,
      TeamId: row.teamId,
      Timestamp: row.timestamp,
      Body: row.body,
      EventId: row.eventId ?? this.legacyId(row),
      IdentityVersion: row.identityVersion ?? 'clicksec.legacy-id.v1',
      ContentHash: digest(JSON.stringify([row.timestamp, row.body])),
      IngestVersion: this.version,
      CohortId: cohortId,
    };
  }

  async insertSource(rows: readonly DedupInputRow[]) {
    await this.storage.insert(
      this.names.prior,
      rows.map(row => ({
        ...this.stored(row),
        EventId: row.eventId ?? '',
        IdentityVersion: row.identityVersion ?? '',
      })),
    );
  }

  async dualWrite(rows: readonly DedupInputRow[]) {
    await this.insertSource(rows);
    const stored = rows.map(row => this.stored(row));
    await this.storage.insert(this.names.shadow, stored);
    await this.storage.insert(this.names.ledger, stored);
  }

  async backfillCohort(input: {
    teamId: string;
    cohortId: string;
    batchSize: number;
  }) {
    if (
      !Number.isInteger(input.batchSize) ||
      input.batchSize < 1 ||
      input.batchSize > 10_000
    ) {
      throw new Error('Backfill batch size is outside the admitted bound');
    }
    const [checkpoint] = await this.storage.rows<{ LastLocator: string }>(
      `SELECT LastLocator FROM ${this.storage.table(this.names.checkpoints)} FINAL
       WHERE TeamId={team:String} AND CohortId={cohort:String} LIMIT 1`,
      { team: input.teamId, cohort: input.cohortId },
    );
    const selected = await this.storage.rows<{
      Locator: string;
      TeamId: string;
      Timestamp: string;
      Body: string;
      EventId: string;
      IdentityVersion: string;
    }>(
      `SELECT Locator, TeamId, toString(Timestamp) AS Timestamp, Body, EventId,
        IdentityVersion FROM ${this.storage.table(this.names.prior)}
       WHERE TeamId={team:String} AND Locator>{after:String}
       ORDER BY Locator LIMIT {limit:UInt32}`,
      {
        team: input.teamId,
        after: checkpoint?.LastLocator ?? '',
        limit: input.batchSize,
      },
    );
    const stored = selected.map(row =>
      this.stored(
        {
          locator: row.Locator,
          teamId: row.TeamId,
          timestamp: row.Timestamp,
          body: row.Body,
          ...(row.EventId === '' ? {} : { eventId: row.EventId }),
          ...(row.IdentityVersion === ''
            ? {}
            : { identityVersion: row.IdentityVersion }),
        },
        input.cohortId,
      ),
    );
    await this.storage.insert(this.names.shadow, stored);
    await this.storage.insert(this.names.ledger, stored);
    const lastLocator = stored.at(-1)?.Locator ?? checkpoint?.LastLocator ?? '';
    const [{ remaining }] = await this.storage.rows<{ remaining: string }>(
      `SELECT count() AS remaining FROM ${this.storage.table(this.names.prior)}
       WHERE TeamId={team:String} AND Locator>{after:String}`,
      { team: input.teamId, after: lastLocator },
    );
    const complete = Number(remaining) === 0;
    await this.storage.insert(this.names.checkpoints, [
      {
        TeamId: input.teamId,
        CohortId: input.cohortId,
        LastLocator: lastLocator,
        Complete: complete ? 1 : 0,
        UpdatedAt: Date.now(),
      },
    ]);
    return { copied: stored.length, complete, lastLocator };
  }

  private readExact(table: string, teamId: string) {
    return this.storage.rows<{ eventId: string; body: string }>(
      `SELECT EventId AS eventId, Body AS body
       FROM ${this.storage.table(table)} FINAL
       WHERE TeamId={team:String} ORDER BY EventId`,
      { team: teamId },
    );
  }

  readShadowExact(teamId: string) {
    return this.readExact(this.names.shadow, teamId);
  }

  readAuthorityExact(teamId: string) {
    return this.readExact(this.names.prior, teamId);
  }

  private collisions(teamId: string) {
    return this.storage.rows<{ eventId: string; contentVariants: string }>(
      `SELECT EventId AS eventId, uniqExact(ContentHash) AS contentVariants
       FROM ${this.storage.table(this.names.ledger)}
       WHERE TeamId={team:String} GROUP BY EventId
       HAVING contentVariants>1 ORDER BY EventId`,
      { team: teamId },
    );
  }

  async compareCohort(teamId: string) {
    const started = performance.now();
    const [[source], exact, [legacy], collisions] = await Promise.all([
      this.storage.rows<{ count: string }>(
        `SELECT count() AS count FROM ${this.storage.table(this.names.prior)}
         WHERE TeamId={team:String}`,
        { team: teamId },
      ),
      this.readShadowExact(teamId),
      this.storage.rows<{ count: string }>(
        `SELECT count() AS count FROM ${this.storage.table(this.names.ledger)}
         WHERE TeamId={team:String}
           AND IdentityVersion='clicksec.legacy-id.v1'`,
        { team: teamId },
      ),
      this.collisions(teamId),
    ]);
    return {
      sourceRows: Number(source.count),
      exactRows: exact.length,
      legacyRows: Number(legacy.count),
      collisions: collisions.length,
      queryMilliseconds: performance.now() - started,
    };
  }

  async activateCohort(input: { teamId: string; cohortId: string }) {
    const collisions = await this.collisions(input.teamId);
    if (collisions.length > 0) {
      await this.storage.insert(
        this.names.quarantine,
        collisions.map(row => ({
          TeamId: input.teamId,
          EventId: row.eventId,
          ContentVariants: Number(row.contentVariants),
          RecordedAt: Date.now(),
        })),
      );
      throw new ClickSecDedupCollisionError();
    }
    const [[source], [ledger]] = await Promise.all([
      this.storage.rows<{ count: string }>(
        `SELECT count() AS count FROM ${this.storage.table(this.names.prior)}
         WHERE TeamId={team:String}`,
        { team: input.teamId },
      ),
      this.storage.rows<{ count: string }>(
        `SELECT count() AS count FROM ${this.storage.table(this.names.ledger)}
         WHERE TeamId={team:String}`,
        { team: input.teamId },
      ),
    ]);
    if (source.count !== ledger.count) {
      throw new Error('Shadow cohort parity mismatch');
    }
    await this.storage.insert(this.names.cohorts, [
      {
        TeamId: input.teamId,
        CohortId: input.cohortId,
        State: 'active',
        UpdatedAt: Date.now(),
      },
    ]);
  }

  async quarantined(teamId: string) {
    const rows = await this.storage.rows<{
      eventId: string;
      contentVariants: string;
    }>(
      `SELECT EventId AS eventId, ContentVariants AS contentVariants
       FROM ${this.storage.table(this.names.quarantine)} FINAL
       WHERE TeamId={team:String} ORDER BY EventId`,
      { team: teamId },
    );
    return rows.map(row => ({
      eventId: row.eventId,
      contentVariants: Number(row.contentVariants),
    }));
  }

  authority() {
    return this.storage.authority();
  }

  async exchangeAuthority() {
    const [{ count }] = await this.storage.rows<{ count: string }>(
      `SELECT count() AS count FROM ${this.storage.table(this.names.cohorts)}
       FINAL WHERE State='active'`,
    );
    if (Number(count) === 0) throw new Error('No admitted cohort is active');
    await this.storage.exchange();
  }

  async rollbackAuthority() {
    if ((await this.authority()) !== 'versioned') {
      throw new Error('Versioned authority is not active');
    }
    await this.storage.exchange();
  }

  waitForBackgroundMerge() {
    return this.storage.waitForMerge();
  }

  retainedPriorFingerprint(teamId: string) {
    return this.storage.fingerprint(this.names.shadow, teamId);
  }

  authorityFingerprint(teamId: string) {
    return this.storage.fingerprint(this.names.prior, teamId);
  }

  cleanup() {
    return this.storage.cleanup();
  }
}
