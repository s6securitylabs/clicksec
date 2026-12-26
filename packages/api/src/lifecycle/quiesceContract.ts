import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const boundedName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

export const GatewayMemberSchema = z
  .object({ gatewayId: boundedName, incarnation: boundedName })
  .strict();

const RevisionSchema = z
  .object({ revision: z.number().int().positive(), digest })
  .strict();

const RetentionSchema = z
  .object({
    effectiveMs: z
      .number()
      .int()
      .positive()
      .max(7 * 86_400_000),
    safetyMarginMs: z.number().int().positive(),
    earliestRequiredAt: z.string().datetime({ offset: true }),
  })
  .strict()
  .refine(value => value.safetyMarginMs < value.effectiveMs, {
    message: 'Safety margin must leave a recoverable horizon',
  });

const DenominatorInputSchema = z
  .object({
    teamId: objectId,
    pipelineId: objectId,
    operationId: objectId,
    prior: RevisionSchema,
    candidate: RevisionSchema,
    members: z.array(GatewayMemberSchema).min(1).max(256),
    sinks: z.array(boundedName).min(1).max(32),
    archiveProfile: z.enum(['durable', 'small']),
    fenceEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    frozenAt: z.string().datetime({ offset: true }),
    retention: RetentionSchema,
  })
  .strict();

export const SwitchReceiptSchema = z
  .object({
    version: z.literal(1),
    commandId: digest,
    teamId: objectId,
    pipelineId: objectId,
    operationId: objectId,
    gatewayId: boundedName,
    incarnation: boundedName,
    fenceEpoch: z.number().int().positive(),
    priorRevision: z.number().int().positive(),
    lastOldSequence: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER),
    identityHash: digest,
    durableAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type SwitchReceipt = z.infer<typeof SwitchReceiptSchema>;
export type QuiesceDenominator = z.infer<typeof DenominatorInputSchema> & {
  receipts: SwitchReceipt[];
  lostMembers: LostMemberDecision[];
};

const duplicate = (values: string[]) => new Set(values).size !== values.length;

export const freezeQuiesceDenominator = (
  input: unknown,
): QuiesceDenominator => {
  const parsed = DenominatorInputSchema.parse(input);
  if (
    duplicate(
      parsed.members.map(item => `${item.gatewayId}/${item.incarnation}`),
    ) ||
    duplicate(parsed.sinks)
  ) {
    throw new Error('Quiesce denominator contains duplicate ownership');
  }
  return { ...parsed, receipts: [], lostMembers: [] };
};

const sameReceipt = (left: SwitchReceipt, right: SwitchReceipt) =>
  JSON.stringify(left) === JSON.stringify(right);

export const recordSwitchReceipt = (
  denominator: QuiesceDenominator,
  input: unknown,
): QuiesceDenominator => {
  const receipt = SwitchReceiptSchema.parse(input);
  const member = denominator.members.find(
    item =>
      item.gatewayId === receipt.gatewayId &&
      item.incarnation === receipt.incarnation,
  );
  if (
    member == null ||
    receipt.teamId !== denominator.teamId ||
    receipt.pipelineId !== denominator.pipelineId ||
    receipt.operationId !== denominator.operationId ||
    receipt.fenceEpoch !== denominator.fenceEpoch ||
    receipt.priorRevision !== denominator.prior.revision
  ) {
    throw new Error('Switch receipt does not belong to the frozen denominator');
  }
  const existing = denominator.receipts.find(
    item => item.gatewayId === receipt.gatewayId,
  );
  if (existing != null) {
    if (sameReceipt(existing, receipt)) return denominator;
    throw new Error('Switch receipt conflicts with durable member receipt');
  }
  return { ...denominator, receipts: [...denominator.receipts, receipt] };
};

type SinkReceipt = {
  gatewayId: string;
  sequence: number;
  sink: string;
  outcome: 'terminal' | 'retry-ledger';
};

export const assessDrain = (
  denominator: QuiesceDenominator,
  sinkReceipts: readonly SinkReceipt[],
) => {
  for (const member of denominator.members) {
    const switchReceipt = denominator.receipts.find(
      item =>
        item.gatewayId === member.gatewayId &&
        item.incarnation === member.incarnation,
    );
    if (switchReceipt == null) {
      return {
        status: 'blocked' as const,
        reason: 'switch-receipt-missing' as const,
        member: `${member.gatewayId}/${member.incarnation}`,
      };
    }
    for (const sink of denominator.sinks) {
      const covered = sinkReceipts.some(
        item =>
          item.gatewayId === member.gatewayId &&
          item.sink === sink &&
          item.sequence === switchReceipt.lastOldSequence &&
          (item.outcome === 'terminal' || item.outcome === 'retry-ledger'),
      );
      if (!covered) {
        return {
          status: 'blocked' as const,
          reason: 'sink-receipt-missing' as const,
          member: `${member.gatewayId}/${member.incarnation}`,
          sink,
        };
      }
    }
  }
  return { status: 'drained' as const };
};

export const LostMemberDecisionSchema = z
  .object({
    member: GatewayMemberSchema,
    disposition: z.enum([
      'return_required',
      'recovered_and_retired',
      'irrecoverable_data_loss',
    ]),
    actor: z
      .object({ userId: objectId, email: z.string().email().max(320) })
      .strict(),
    reason: z.string().trim().min(1).max(512),
    decidedAt: z.string().datetime({ offset: true }),
    deadline: z.string().datetime({ offset: true }),
    credentialFenced: z.boolean(),
    source: z
      .object({
        kind: z.enum(['archive', 'neutral-held']),
        receiptCommandId: digest,
        throughSequence: z
          .number()
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER),
        identityHash: digest,
        count: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    sinks: z
      .array(
        z
          .object({
            sink: boundedName,
            accepted: z.number().int().nonnegative(),
            rejected: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(32),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.disposition === 'recovered_and_retired' &&
      (!value.credentialFenced || value.source == null)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Recovered member requires fenced credentials and durable source',
      });
    }
  });

export type LostMemberDecision = z.infer<typeof LostMemberDecisionSchema>;

export const parseLostMemberDecision = (
  input: unknown,
  denominator: QuiesceDenominator,
) => {
  const decision = LostMemberDecisionSchema.parse(input);
  const switchReceipt = denominator.receipts.find(
    receipt =>
      receipt.gatewayId === decision.member.gatewayId &&
      receipt.incarnation === decision.member.incarnation,
  );
  const exactRecovery =
    decision.disposition !== 'recovered_and_retired' ||
    (switchReceipt != null &&
      decision.source != null &&
      decision.source.receiptCommandId === switchReceipt.commandId &&
      decision.source.throughSequence === switchReceipt.lastOldSequence &&
      decision.source.identityHash === switchReceipt.identityHash &&
      decision.source.count === switchReceipt.lastOldSequence &&
      new Set(decision.sinks.map(item => item.sink)).size ===
        denominator.sinks.length &&
      decision.sinks.every(
        item => item.accepted === decision.source?.count && item.rejected === 0,
      ));
  if (
    !denominator.members.some(
      item =>
        item.gatewayId === decision.member.gatewayId &&
        item.incarnation === decision.member.incarnation,
    ) ||
    decision.sinks.some(item => !denominator.sinks.includes(item.sink)) ||
    !exactRecovery ||
    (decision.disposition === 'recovered_and_retired' &&
      denominator.sinks.some(
        sink => !decision.sinks.some(item => item.sink === sink),
      ))
  ) {
    throw new Error(
      'Lost-member decision does not exactly cover the frozen denominator',
    );
  }
  return decision;
};
