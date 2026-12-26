import { parseArgs } from 'node:util';

import mongoose from 'mongoose';

import { initializeExistingPipelineCryptoRuntime } from '@/pipelines/secrets';

import { countForRestore, restorePlainWebhooks } from './allTeams';
import { ChannelSecretError } from './types';

// Run this before going back to a release that keeps webhooks in plain text.
// See docs/clicksec/notification-channels.md.

const USAGE = `Usage: node /app/packages/api/build/storage/channels/restoreWebhooks.js [--apply]
Without --apply it only counts. Stop ClickSec before you use --apply.`;

async function main() {
  const { values } = parseArgs({ options: { apply: { type: 'boolean' } } });
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is not set');
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try {
    const counts = await countForRestore();
    process.stdout.write(
      `Encrypted webhooks: ${counts.channels}\n` +
        `Webhooks already in plain text: ${counts.notConverted}\n` +
        `Other channels, which an older release cannot use: ${counts.otherChannels}\n`,
    );
    if (!values.apply) {
      process.stdout.write('Nothing was changed. Add --apply to restore.\n');
      return;
    }
    await initializeExistingPipelineCryptoRuntime();
    const { restored } = await restorePlainWebhooks();
    process.stdout.write(
      `Restored ${restored} webhooks in plain text. Start the older release now, not this one: this one would encrypt them again.\n`,
    );
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error: unknown) => {
  // Other messages could quote a record or the database address.
  const reason =
    error instanceof ChannelSecretError
      ? 'A webhook could not be decrypted. No webhook was changed.'
      : `Stopped: ${error instanceof Error ? error.name : 'unknown error'}. Nothing was lost: every webhook is still stored in at least one form. Solve the problem and run this again.`;
  process.stderr.write(`${reason}\n${USAGE}\n`);
  process.exitCode = 1;
});
