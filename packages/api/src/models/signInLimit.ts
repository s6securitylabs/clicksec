import mongoose, { Schema } from 'mongoose';

// Neither holds an address or a cookie that could be read back: the ids are
// SHA-256 digests. MongoDB removes both by itself.

/** Failed sign-ins for one account address, sender or known browser. */
interface ISignInFailures {
  _id: string;
  count: number;
  expiresAt: Date;
}

const SignInFailuresSchema = new Schema<ISignInFailures>({
  _id: { type: String, required: true },
  count: { type: Number, required: true },
  expiresAt: { type: Date, required: true },
});
SignInFailuresSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const SignInFailures = mongoose.model<ISignInFailures>(
  'SignInFailures',
  SignInFailuresSchema,
);

/** A browser in which somebody has signed in to one account before. */
interface IKnownBrowser {
  _id: string;
  expiresAt: Date;
}

const KnownBrowserSchema = new Schema<IKnownBrowser>({
  _id: { type: String, required: true },
  expiresAt: { type: Date, required: true },
});
KnownBrowserSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const KnownBrowser = mongoose.model<IKnownBrowser>(
  'KnownBrowser',
  KnownBrowserSchema,
);
