import mongoose from 'mongoose';

import Alert from '@/models/alert';
import SuppressionRule, {
  type ISuppressionRule,
} from '@/models/suppressionRule';

const validObjectId = (id: string) => mongoose.Types.ObjectId.isValid(id);

/**
 * One enabled rule per detection is enforced by a unique partial index. Surface
 * that as a conflict the caller can act on rather than an unhandled E11000,
 * which reached the client as a 500 (P9-LOW-01).
 */
export class DuplicateEnabledRuleError extends Error {}

const isDuplicateKey = (e: unknown): boolean =>
  typeof e === 'object' && e != null && Reflect.get(e, 'code') === 11000;

export type SuppressionRuleInputBody = Readonly<{
  alertId: string;
  name: string;
  windowMinutes: number;
  enabled?: boolean;
}>;

/** Rules for the caller's team only. */
export const listSuppressionRules = async (team: string) =>
  SuppressionRule.find({ team }).sort({ _id: 1 }).lean();

/**
 * Create a rule. Returns null when the target detection does not belong to the
 * team, so a cross-team attempt is indistinguishable from a missing detection.
 */
export const createSuppressionRule = async (
  team: string,
  input: SuppressionRuleInputBody,
  createdBy?: mongoose.Types.ObjectId | string,
): Promise<mongoose.HydratedDocument<ISuppressionRule> | null> => {
  if (!validObjectId(input.alertId)) return null;
  const alert = await Alert.exists({ _id: input.alertId, team });
  if (alert == null) return null;
  try {
    return await new SuppressionRule({
      team,
      alert: input.alertId,
      name: input.name,
      windowMinutes: input.windowMinutes,
      enabled: input.enabled ?? true,
      ...(createdBy != null && { createdBy }),
    }).save();
  } catch (e) {
    if (isDuplicateKey(e)) throw new DuplicateEnabledRuleError();
    throw e;
  }
};

export const updateSuppressionRule = async (
  team: string,
  id: string,
  input: Partial<Pick<ISuppressionRule, 'name' | 'windowMinutes' | 'enabled'>>,
) => {
  if (!validObjectId(id)) return null;
  try {
    return await SuppressionRule.findOneAndUpdate({ _id: id, team }, input, {
      new: true,
      runValidators: true,
    });
  } catch (e) {
    // Re-enabling a rule when another is already enabled for the detection.
    if (isDuplicateKey(e)) throw new DuplicateEnabledRuleError();
    throw e;
  }
};

export const deleteSuppressionRule = async (team: string, id: string) => {
  if (!validObjectId(id)) return null;
  return SuppressionRule.findOneAndDelete({ _id: id, team });
};

/**
 * Remove rules belonging to detections that are being deleted, so they do not
 * orphan and silently apply to a future detection reusing the id (P9-LOW-01).
 */
export const deleteSuppressionRulesForAlerts = async (
  team: string,
  alertIds: readonly (mongoose.Types.ObjectId | string)[],
) => {
  if (alertIds.length === 0) return;
  await SuppressionRule.deleteMany({ team, alert: { $in: [...alertIds] } });
};
