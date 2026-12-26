import { X509Certificate } from 'node:crypto';

import type { createCertificateLifecycleHarness } from '@/fleet/__tests__/certificateLifecycleHarness';
import { AgentConnectionModel } from '@/models/agentConnection';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';

const date = (value: Date) =>
  value.toISOString().replace(/[-:]/g, '').replace('T', '').slice(2, 14) + 'Z';

/** Shorten only the first disposable issued leaf to exercise the real timer.
 * Production issuer lifetime remains 1..48 hours. This signed fixture leaf has
 * the same CSR, serial, CA and owned subject; no production clock override.
 */
export function accelerateFirstSupervisorRenewal(
  harness: Awaited<ReturnType<typeof createCertificateLifecycleHarness>>,
  instanceUid: string,
) {
  let applied = false;
  let interrupted = false;
  let releaseReply!: () => void;
  const withheldReply = new Promise<void>(done => {
    releaseReply = done;
  });
  harness.transformResponses(async (requestBody, responseBody) => {
    const request = AgentToServer.toObject(AgentToServer.decode(requestBody), {
      bytes: Buffer,
      longs: Number,
    });
    const response = ServerToAgent.toObject(
      ServerToAgent.decode(responseBody),
      { bytes: Buffer, longs: Number },
    );
    if (Buffer.from(request.instanceUid).toString('hex') !== instanceUid)
      return responseBody;
    if (applied) {
      const accepted = await AgentConnectionModel.findOne({
        instanceUid,
      }).lean();
      if (
        accepted?.active?.generation === 1 &&
        accepted.active.auditCompleted
      ) {
        // The server retired the old fingerprint, but the client has not yet
        // received an HTTP acknowledgement. Withhold every concurrent reply;
        // allowing a second reply through could prematurely promote candidate.
        interrupted = true;
        await withheldReply;
      }
      return responseBody;
    }
    const csr =
      request.connectionSettingsRequest?.opamp?.certificateRequest?.csr;
    const offered = response.connectionSettings?.opamp?.certificate;
    if (
      Buffer.from(request.instanceUid).toString('hex') !== instanceUid ||
      !csr ||
      !offered?.cert
    )
      return responseBody;
    const receipt = await AgentConnectionModel.findOne({
      instanceUid,
    }).orFail();
    if (!receipt.pending?.certificate)
      throw new Error('Owned accelerated pending certificate missing');
    applied = true;
    const fixture = harness.certificates;
    const path = fixture.path;
    await fixture.files.write(path('accelerated.csr'), Buffer.from(csr));
    await fixture.files.write(path('accelerated.index'), '');
    await fixture.files.write(
      path('accelerated.serial'),
      receipt.pending.serial + '\n',
    );
    await fixture.files.write(
      path('accelerated.cnf'),
      [
        '[ca]',
        'default_ca = isolated_client',
        '[isolated_client]',
        `database = ${path('accelerated.index')}`,
        `serial = ${path('accelerated.serial')}`,
        `new_certs_dir = ${fixture.files.directory}`,
        'default_md = sha256',
        'unique_subject = no',
        'policy = owned',
        'copy_extensions = none',
        'x509_extensions = client',
        '[owned]',
        'commonName = supplied',
        '[client]',
        'basicConstraints = critical,CA:FALSE',
        'keyUsage = critical,digitalSignature',
        'extendedKeyUsage = clientAuth',
        `subjectAltName = URI:spiffe://clicksec/team/${receipt.team}/agents/${instanceUid}/role/${receipt.role}`,
      ].join('\n') + '\n',
    );
    // Already near the renewal threshold, still valid through the first reconnect.
    await fixture.run(
      'ca',
      '-batch',
      '-notext',
      '-config',
      path('accelerated.cnf'),
      '-cert',
      path('client-ca.crt'),
      '-keyfile',
      path('client-ca.key'),
      '-in',
      path('accelerated.csr'),
      '-out',
      path('accelerated.crt'),
      '-subj',
      `/CN=clicksec-instance-${instanceUid}`,
      '-startdate',
      date(new Date(Date.now() - 120_000)),
      '-enddate',
      date(new Date(Date.now() + 60_000)),
    );
    const pem = await fixture.files.read(path('accelerated.crt'));
    const leaf = new X509Certificate(pem);
    await AgentConnectionModel.updateOne(
      {
        _id: receipt._id,
        'pending.correlationId': receipt.pending.correlationId,
      },
      {
        $set: {
          'pending.certificate': pem,
          'pending.fingerprint': leaf.fingerprint256,
          'pending.expiresAt': new Date(leaf.validTo),
        },
      },
    );
    offered.cert = Buffer.from(pem);
    return Buffer.from(
      ServerToAgent.encode(ServerToAgent.fromObject(response)).finish(),
    );
  });
  return {
    interrupted: () => interrupted,
    releaseReply,
    close: () => {
      releaseReply();
      harness.transformResponses(undefined);
    },
  };
}
