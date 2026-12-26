import mongoose from 'mongoose';

import { issueEnrollmentToken } from '@/controllers/team';

export const createEnrollmentCredential = async (
  teamId: mongoose.Types.ObjectId,
  instanceUid: Buffer,
  role?: 'edge' | 'gateway',
) =>
  (
    await issueEnrollmentToken({
      teamId,
      instanceUid: instanceUid.toString('hex'),
      role,
      expiresInMinutes: 60,
      createdBy: new mongoose.Types.ObjectId(),
    })
  ).rawToken;
