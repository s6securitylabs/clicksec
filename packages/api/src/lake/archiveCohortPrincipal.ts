import { createHash, createHmac } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { archiveSetting } from '@/lake/archiveStorage';
import type { ExportOwner } from '@/lake/exportCohort';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';

const quote = (value: string) => `\`${value.replaceAll('`', '``')}\``;

/** A per-intent ClickHouse principal loses all table write and DDL privileges
 * after CTAS. The privileged provisioning client is never used for export. */
export class ArchiveCohortPrincipal {
  readonly client;
  readonly username: string;
  constructor(
    private readonly provisioner: ReturnType<typeof createNativeClient>,
    configuration: ProductionLakeConfiguration,
    owner: ExportOwner,
    private readonly database: string,
    private readonly table: string,
  ) {
    const secret = archiveSetting(process.env.CLICKSEC_ARCHIVE_COHORT_SECRET);
    if (secret.length < 32)
      throw new Error(
        'Archive cohort secret must contain at least 32 characters',
      );
    this.username = `clicksec_cohort_${createHash('sha256').update(`${owner.teamId}\0${owner.pipelineId}\0${owner.commandId}`).digest('hex').slice(0, 24)}`;
    const password = createHmac('sha256', secret)
      .update(this.username)
      .digest('hex');
    this.client = createNativeClient({
      url: archiveSetting(configuration.clickhouseUrl),
      username: this.username,
      password,
      request_timeout: 30000,
      application: 'clicksec-closed-cohort',
    });
    this.passwordHash = createHash('sha256').update(password).digest('hex');
  }
  private readonly passwordHash: string;
  private target() {
    return `${quote(this.database)}.${quote(this.table)}`;
  }
  async provision(sourceTable: string) {
    await this.provisioner.command({
      query: `CREATE USER IF NOT EXISTS ${quote(this.username)} IDENTIFIED WITH sha256_hash BY {passwordHash:String}`,
      query_params: { passwordHash: this.passwordHash },
    });
    await this.provisioner.command({
      query: `GRANT SELECT ON ${quote(this.database)}.${quote(sourceTable)} TO ${quote(this.username)}`,
    });
    await this.provisioner.command({
      query: `GRANT CREATE TABLE, INSERT, SELECT ON ${this.target()} TO ${quote(this.username)}`,
    });
  }
  async closeWrites() {
    await this.provisioner.command({
      query: `REVOKE ALL ON *.* FROM ${quote(this.username)}`,
    });
    await this.provisioner.command({
      query: `GRANT SELECT ON ${this.target()} TO ${quote(this.username)}`,
    });
    await this.provisioner.command({
      query: `GRANT S3, CREATE TEMPORARY TABLE ON *.* TO ${quote(this.username)}`,
    });
    const roles = await this.provisioner.query({
      query:
        'SELECT count() AS n FROM system.role_grants WHERE user_name={user:String}',
      query_params: { user: this.username },
      format: 'JSONEachRow',
    });
    const roleRows: unknown = await roles.json();
    if (
      !Array.isArray(roleRows) ||
      roleRows.length !== 1 ||
      Number(Reflect.get(roleRows[0], 'n')) !== 0
    )
      throw new Error('Archive cohort principal has inherited privileges');
    for (const privilege of [
      'INSERT',
      'CREATE TABLE',
      'DROP TABLE',
      'TRUNCATE',
      'ALTER DELETE',
      'ALTER UPDATE',
      'ALTER ADD COLUMN',
      'ALTER MODIFY COLUMN',
      'ALTER DROP COLUMN',
    ]) {
      const result = await this.client.exec({
        query: `CHECK GRANT ${privilege} ON ${this.target()}`,
      });
      const chunks: Buffer[] = [];
      for await (const chunk of result.stream) chunks.push(Buffer.from(chunk));
      if (Number(Buffer.concat(chunks).toString().trim()) !== 0)
        throw new Error('Archive cohort write closure is not verified');
    }
  }
  async close() {
    await this.client.close();
  }
}
