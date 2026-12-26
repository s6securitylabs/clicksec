import { createHash } from 'node:crypto';

export type DedupScalar = string | number | boolean;
export type ClickSecDedupClient = {
  command(args: {
    query: string;
    query_params?: Record<string, DedupScalar>;
  }): Promise<unknown>;
  insert(args: {
    table: string;
    values: readonly Record<string, unknown>[];
    format: 'JSONEachRow';
  }): Promise<unknown>;
  query(args: {
    query: string;
    query_params?: Record<string, DedupScalar>;
    format: 'JSONEachRow';
  }): Promise<{ json<T>(): Promise<T[]> }>;
};

export type DedupTableNames = {
  prior: string;
  shadow: string;
  ledger: string;
  checkpoints: string;
  quarantine: string;
  cohorts: string;
};

const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');

export class ClickSecDedupStorage {
  private readonly client: ClickSecDedupClient;
  readonly database: string;
  readonly names: DedupTableNames;

  constructor(options: {
    client: ClickSecDedupClient;
    database: string;
    runId: string;
  }) {
    if (!/^[a-z0-9_]{1,40}$/.test(options.database)) {
      throw new Error('ClickHouse database identifier is not safe');
    }
    if (!/^[a-z0-9_]{1,40}$/.test(options.runId)) {
      throw new Error('ClickSec dedup run identifier is not safe');
    }
    this.client = options.client;
    this.database = options.database;
    this.names = {
      prior: `${options.runId}_logs`,
      shadow: `${options.runId}_logs_v1_shadow`,
      ledger: `${options.runId}_identity_ledger`,
      checkpoints: `${options.runId}_checkpoints`,
      quarantine: `${options.runId}_quarantine`,
      cohorts: `${options.runId}_cohorts`,
    };
  }

  table(name: string) {
    return `${this.database}.${name}`;
  }

  async rows<T>(query: string, query_params?: Record<string, DedupScalar>) {
    const result = await this.client.query({
      query,
      query_params,
      format: 'JSONEachRow',
    });
    return result.json<T>();
  }

  command(query: string, query_params?: Record<string, DedupScalar>) {
    return this.client.command({ query, query_params });
  }

  insert(table: string, values: readonly Record<string, unknown>[]) {
    if (values.length === 0) return Promise.resolve();
    return this.client.insert({
      table: this.table(table),
      values,
      format: 'JSONEachRow',
    });
  }

  async initialize() {
    const columns = `Locator String, TeamId String, Timestamp DateTime64(9),
      Body String, EventId String DEFAULT '',
      IdentityVersion LowCardinality(String) DEFAULT '',
      ContentHash String DEFAULT '', IngestVersion UInt64 DEFAULT 0,
      CohortId String DEFAULT ''`;
    await this.command(
      `CREATE TABLE IF NOT EXISTS ${this.table(this.names.prior)} (${columns})
       ENGINE=MergeTree ORDER BY (TeamId, Locator)`,
    );
    await this.command(
      `CREATE TABLE IF NOT EXISTS ${this.table(this.names.shadow)} (${columns})
       ENGINE=ReplacingMergeTree(IngestVersion) ORDER BY (TeamId, EventId)`,
    );
    await this.command(`SYSTEM STOP MERGES ${this.table(this.names.shadow)}`);
    await this.command(
      `CREATE TABLE IF NOT EXISTS ${this.table(this.names.ledger)} (${columns})
       ENGINE=MergeTree ORDER BY (TeamId, EventId, ContentHash, Locator)`,
    );
    await this.command(
      `CREATE TABLE IF NOT EXISTS ${this.table(this.names.checkpoints)}
       (TeamId String, CohortId String, LastLocator String, Complete UInt8, UpdatedAt UInt64)
       ENGINE=ReplacingMergeTree(UpdatedAt) ORDER BY (TeamId, CohortId)`,
    );
    await this.command(
      `CREATE TABLE IF NOT EXISTS ${this.table(this.names.quarantine)}
       (TeamId String, EventId String, ContentVariants UInt64, RecordedAt UInt64)
       ENGINE=ReplacingMergeTree(RecordedAt) ORDER BY (TeamId, EventId)`,
    );
    await this.command(
      `CREATE TABLE IF NOT EXISTS ${this.table(this.names.cohorts)}
       (TeamId String, CohortId String, State LowCardinality(String), UpdatedAt UInt64)
       ENGINE=ReplacingMergeTree(UpdatedAt) ORDER BY (TeamId, CohortId)`,
    );
  }

  async authority() {
    const [row] = await this.rows<{ engine: string }>(
      `SELECT engine FROM system.tables WHERE database={database:String}
       AND name={name:String}`,
      { database: this.database, name: this.names.prior },
    );
    return row.engine === 'ReplacingMergeTree' ? 'versioned' : 'prior';
  }

  exchange() {
    return this.command(
      `EXCHANGE TABLES ${this.table(this.names.prior)} AND ${this.table(this.names.shadow)}`,
    );
  }

  async waitForMerge() {
    const countParts = async () => {
      const [row] = await this.rows<{ count: string }>(
        `SELECT count() AS count FROM system.parts WHERE active
         AND database={database:String} AND table={table:String}`,
        { database: this.database, table: this.names.prior },
      );
      return Number(row.count);
    };
    const partsBefore = await countParts();
    await this.command(`SYSTEM START MERGES ${this.table(this.names.prior)}`);
    await this.command(`OPTIMIZE TABLE ${this.table(this.names.prior)}`);
    return { partsBefore, partsAfter: await countParts() };
  }

  async fingerprint(table: string, teamId: string) {
    const rows = await this.rows<{
      Locator: string;
      Timestamp: string;
      Body: string;
    }>(
      `SELECT Locator, toString(Timestamp) AS Timestamp, Body FROM ${this.table(table)}
       WHERE TeamId={team:String} ORDER BY Locator`,
      { team: teamId },
    );
    return { rows: rows.length, hash: digest(JSON.stringify(rows)) };
  }

  async cleanup() {
    for (const table of Object.values(this.names).reverse()) {
      await this.command(`DROP TABLE IF EXISTS ${this.table(table)} SYNC`);
    }
  }
}
