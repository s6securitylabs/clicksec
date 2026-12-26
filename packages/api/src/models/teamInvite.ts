import type { UserRole } from '@hyperdx/common-utils/dist/governancePermissions';
import mongoose, { Schema } from 'mongoose';
import ms from 'ms';

interface ITeamInvite {
  createdAt: Date;
  email: string;
  name?: string;
  teamId: string;
  token: string;
  updatedAt: Date;
  role?: UserRole;
}

const TeamInviteSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
    },
    name: String,
    role: {
      type: String,
      enum: ['viewer', 'analyst', 'operator'],
      default: 'viewer',
    },
    email: {
      type: String,
      required: true,
    },
    token: {
      type: String,
      required: true,
    },
  },
  {
    timestamps: true,
  },
);

TeamInviteSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: ms('30d') / 1000 },
);

TeamInviteSchema.index({ teamId: 1, email: 1 }, { unique: true });

export default mongoose.model<ITeamInvite>('TeamInvite', TeamInviteSchema);
