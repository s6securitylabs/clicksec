import mongoose from 'mongoose';

import type { CoreStorage } from '@/services/singleNodeHotContract';

// One majority document contains capability, holds, policy and every submitted
// attempt. Their compare-and-swap cannot expose an unfenced intermediate state.
export default mongoose.model<{ teamId: string; value: CoreStorage }>(
  'SingleNodeHotStorage',
  new mongoose.Schema(
    {
      teamId: { type: String, unique: true, required: true },
      value: { type: mongoose.Schema.Types.Mixed, required: true },
    },
    { strict: 'throw' },
  ),
);
