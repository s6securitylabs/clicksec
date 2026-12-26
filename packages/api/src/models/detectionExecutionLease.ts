import mongoose, { Schema } from 'mongoose';

export interface IDetectionExecutionLease {
  _id: string;
  team: mongoose.Types.ObjectId;
  alert: mongoose.Types.ObjectId;
  executionId: string;
  token: string;
  until: Date;
}
const schema = new Schema<IDetectionExecutionLease>({
  _id: { type: String, required: true },
  team: { type: Schema.Types.ObjectId, ref: 'Team', required: true },
  alert: { type: Schema.Types.ObjectId, ref: 'Alert', required: true },
  executionId: { type: String, required: true },
  token: { type: String, required: true },
  until: { type: Date, required: true },
});
export default mongoose.model<IDetectionExecutionLease>(
  'DetectionExecutionLease',
  schema,
);
