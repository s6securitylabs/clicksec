import mongoose, { Schema } from 'mongoose';

import type { ObjectId } from '.';

/**
 * Hard ceiling on a suppression window. An unbounded window would let a rule
 * silence a detection forever, which is indistinguishable from the detection
 * being broken.
 */
export const MAX_SUPPRESSION_WINDOW_MINUTES = 24 * 60;

/**
 * A rule-driven suppression window for one detection. Distinct from the
 * detection's manual `silenced` field, which is an operator-initiated mute with
 * an explicit end time. Suppression is automatic and repeats per group key.
 */
export interface ISuppressionRule {
  _id: ObjectId;
  team: ObjectId;
  alert: ObjectId;
  name: string;
  enabled: boolean;
  windowMinutes: number;
  createdBy?: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const suppressionRuleSchema = new Schema<ISuppressionRule>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
    },
    alert: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Alert',
      required: true,
    },
    name: { type: String, required: true, maxlength: 256 },
    enabled: { type: Boolean, required: true, default: true },
    windowMinutes: {
      type: Number,
      required: true,
      min: 1,
      max: MAX_SUPPRESSION_WINDOW_MINUTES,
      validate: {
        validator: Number.isInteger,
        message: 'windowMinutes must be a whole number of minutes',
      },
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false,
    },
  },
  { timestamps: true },
);

// One active rule per detection keeps the decision unambiguous; a second
// enabled rule would make "which window applied" depend on query order.
suppressionRuleSchema.index(
  { team: 1, alert: 1 },
  { unique: true, partialFilterExpression: { enabled: true } },
);

export default mongoose.model<ISuppressionRule>(
  'SuppressionRule',
  suppressionRuleSchema,
);
