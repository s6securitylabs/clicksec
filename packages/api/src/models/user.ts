import {
  RoleSchema,
  type UserRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
// @ts-ignore don't install the @types for this package, as it conflicts with mongoose
import passportLocalMongoose from '@hyperdx/passport-local-mongoose';
import mongoose, { Schema } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';

type ObjectId = mongoose.Types.ObjectId;

export interface IUser {
  _id: ObjectId;
  accessKey: string;
  createdAt: Date;
  email: string;
  name: string;
  team: ObjectId;
  lifecycleOperator: boolean;
  role?: UserRole;
  roleVersion?: number;
  oidcIssuer?: string;
  oidcSubject?: string;
  /**
   * Goes up when all sessions but one must end. A session keeps the number it
   * began with, and counts only while the two are the same. Missing means 0.
   */
  sessionVersion?: number;
}

export type UserDocument = mongoose.HydratedDocument<IUser>;

const UserSchema = new Schema(
  {
    name: String,
    email: {
      type: String,
      required: true,
    },
    team: { type: mongoose.Schema.Types.ObjectId, ref: 'Team' },
    accessKey: {
      type: String,
      default: function genUUID() {
        return uuidv4();
      },
    },
    lifecycleOperator: {
      type: Boolean,
      default: false,
      immutable: true,
    },
    role: { type: String, enum: RoleSchema.options },
    roleVersion: { type: Number, default: 0 },
    oidcIssuer: String,
    oidcSubject: String,
    sessionVersion: Number,
    // How `hash` was made. Missing when the plug-in below made it. That one adds
    // `hash` and `salt`, but storage/teams makes and checks the passwords.
    passwordMethod: { type: String, select: false },
  },
  {
    timestamps: true,
  },
);

UserSchema.virtual('hasPasswordAuth').get(function (this: IUser) {
  return true;
});

UserSchema.plugin(passportLocalMongoose, {
  usernameField: 'email',
  usernameLowerCase: true,
  usernameCaseInsensitive: true,
});

UserSchema.index({ email: 1 }, { unique: true });
UserSchema.index({ accessKey: 1 }, { unique: true });
UserSchema.index(
  { oidcIssuer: 1, oidcSubject: 1 },
  { unique: true, sparse: true },
);

export default mongoose.model<IUser>('User', UserSchema);
