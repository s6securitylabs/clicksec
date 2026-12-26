import * as path from 'path';
import * as protobuf from 'protobufjs';
import { z } from 'zod';

import {
  type DeliveryReceipt,
  encodeDeliveryReceipt,
} from '@/lifecycle/deliveryReceiptContract';
import { advanceLifecycleAfterSwitchReceipt } from '@/lifecycle/pipelineLifecycleCoordinator';
import {
  freezeQuiesceDenominator,
  LostMemberDecisionSchema,
  type QuiesceDenominator,
  recordSwitchReceipt,
  type SwitchReceipt,
  SwitchReceiptSchema,
} from '@/lifecycle/quiesceContract';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import {
  acceptFailureInventoryResponse,
  nextFailureInventory,
} from '@/opamp/services/failureInventoryService';
import { acceptLifecycleDeliveryReceipt } from '@/opamp/services/lifecycleDeliveryReceiptService';
import {
  type LifecycleCustomMessage,
  lifecycleGatewayFilter,
  type LifecycleGatewayIdentity,
  sameSwitchReceipt,
} from '@/opamp/services/lifecycleReceiptBridgeSupport';
import { acceptRedriveRefusal } from '@/opamp/services/redriveRefusalService';
import {
  acceptRedriveReceipt,
  nextRedrive,
} from '@/opamp/services/redriveService';
const lifecycleRoot = protobuf.loadSync(
  path.resolve(__dirname, '../proto/clicksec_lifecycle.proto'),
);
const SwitchInstructionType = lifecycleRoot.lookupType(
  'clicksec.lifecycle.v1.SwitchInstruction',
);
const SwitchReceiptType = lifecycleRoot.lookupType(
  'clicksec.lifecycle.v1.SwitchReceipt',
);

const instructionSchema = SwitchReceiptSchema.omit({
  version: true,
  lastOldSequence: true,
  identityHash: true,
  durableAt: true,
});

type SwitchInstruction = ReturnType<typeof instructionSchema.parse>;

const encode = (
  type: typeof SwitchInstructionType,
  value: Record<string, unknown>,
) => {
  const error = type.verify(value);
  if (error != null) throw new Error(`Invalid lifecycle payload: ${error}`);
  return Buffer.from(type.encode(type.create(value)).finish());
};

const decode = (type: typeof SwitchInstructionType, data: Buffer) =>
  type.toObject(type.decode(data), {
    longs: Number,
    defaults: false,
    arrays: true,
    objects: true,
  });

export const encodeSwitchInstruction = (input: SwitchInstruction) => {
  const value = instructionSchema.parse(input);
  return encode(SwitchInstructionType, value);
};

export const decodeSwitchInstruction = (data: Buffer): SwitchInstruction =>
  instructionSchema.parse(decode(SwitchInstructionType, data));

export const encodeSwitchReceipt = (input: unknown) => {
  const value = SwitchReceiptSchema.parse(input);
  return encode(SwitchReceiptType, value);
};

export const decodeSwitchReceipt = (data: Buffer): SwitchReceipt =>
  SwitchReceiptSchema.parse(decode(SwitchReceiptType, data));

type ReceiptDenominator = Omit<QuiesceDenominator, 'receipts' | 'lostMembers'> &
  Partial<Pick<QuiesceDenominator, 'receipts' | 'lostMembers'>>;

type ReceiptLookup = {
  teamId: string;
  operationId: string;
  commandId: string;
  gatewayId: string;
  incarnation: string;
  fenceEpoch: number;
};

const receiptKey = (receipt: ReceiptLookup) =>
  [
    receipt.teamId,
    receipt.operationId,
    receipt.commandId,
    receipt.gatewayId,
    receipt.incarnation,
    receipt.fenceEpoch,
  ].join(':');

export class LifecycleReceiptService {
  private readonly receipts = new Map<string, SwitchReceipt>();

  async accept(
    message: LifecycleCustomMessage,
    denominator: ReceiptDenominator,
  ): Promise<SwitchReceipt> {
    if (
      message.capability !== 'io.clicksec.lifecycle.v1' ||
      message.type !== 'switch-receipt'
    ) {
      throw new Error('Unsupported lifecycle custom message');
    }
    const decodedReceipt =
      message.data == null
        ? message.receipt
        : decodeSwitchReceipt(message.data);
    const updated = recordSwitchReceipt(
      {
        ...denominator,
        receipts: denominator.receipts ?? [],
        lostMembers: denominator.lostMembers ?? [],
      },
      decodedReceipt,
    );
    const receipt = updated.receipts.at(-1);
    if (receipt == null) throw new Error('Lifecycle receipt missing');
    const key = receiptKey(receipt);
    const existing = this.receipts.get(key);
    if (
      existing != null &&
      JSON.stringify(existing) !== JSON.stringify(receipt)
    ) {
      throw new Error('Lifecycle receipt conflicts with durable command');
    }
    this.receipts.set(key, receipt);
    return receipt;
  }

  instruction(input: SwitchInstruction) {
    return {
      capability: 'io.clicksec.lifecycle.v1' as const,
      type: 'switch-instruction' as const,
      data: encodeSwitchInstruction(input),
    };
  }

  async lookup(input: ReceiptLookup): Promise<SwitchReceipt | undefined> {
    return this.receipts.get(receiptKey(input));
  }
}

export const lifecycleReceiptService = new LifecycleReceiptService();
export { encodeDeliveryReceipt };
export type { LifecycleCustomMessage, LifecycleGatewayIdentity };

const asDenominator = (input: unknown): QuiesceDenominator => {
  const record = z.record(z.string(), z.unknown()).parse(input);
  const {
    receipts: _receipts,
    lostMembers: _lostMembers,
    applyOffers: _applyOffers,
    applyReceipts: _applyReceipts,
    deliveryReceipts: _deliveryReceipts,
    ...frozen
  } = record;
  const denominator = freezeQuiesceDenominator(frozen);
  return {
    ...denominator,
    receipts: z.array(SwitchReceiptSchema).parse(record.receipts ?? []),
    lostMembers: z
      .array(LostMemberDecisionSchema)
      .parse(record.lostMembers ?? []),
  };
};

export class MongoLifecycleReceiptBridge {
  async accept(
    identity: LifecycleGatewayIdentity,
    message: LifecycleCustomMessage,
  ): Promise<
    | SwitchReceipt
    | DeliveryReceipt
    | Awaited<ReturnType<typeof acceptRedriveReceipt>>
    | Awaited<ReturnType<typeof acceptFailureInventoryResponse>>
    | Awaited<ReturnType<typeof acceptRedriveRefusal>>
  > {
    if (message.type === 'redrive-refusal') {
      return acceptRedriveRefusal(identity, message);
    }
    if (message.type === 'failure-inventory-response') {
      return acceptFailureInventoryResponse(identity, message);
    }
    if (message.type === 'redrive-receipt') {
      return acceptRedriveReceipt(identity, message);
    }
    if (message.type === 'delivery-receipt') {
      return acceptLifecycleDeliveryReceipt(identity, message);
    }
    if (
      message.capability !== 'io.clicksec.lifecycle.v1' ||
      message.type !== 'switch-receipt' ||
      message.data == null
    ) {
      throw new Error('Unsupported lifecycle custom message');
    }
    const receipt = decodeSwitchReceipt(Buffer.from(message.data));
    if (
      receipt.teamId !== identity.teamId ||
      receipt.gatewayId !== identity.gatewayId ||
      receipt.incarnation !== identity.incarnation
    ) {
      throw new Error('Lifecycle receipt transport identity mismatch');
    }
    const operation = await PipelineLifecycleOperationModel.findOne({
      _id: receipt.operationId,
      team: identity.teamId,
      pipeline: receipt.pipelineId,
      'denominator.members': {
        $elemMatch: {
          gatewayId: identity.gatewayId,
          incarnation: identity.incarnation,
        },
      },
    });
    if (operation == null) {
      throw new Error('Lifecycle receipt operation not found');
    }
    const denominator = asDenominator(operation.denominator);
    const updated = recordSwitchReceipt(denominator, receipt);
    const existing = denominator.receipts.find(
      item => item.gatewayId === receipt.gatewayId,
    );
    if (existing != null) {
      if (operation.active && operation.state === 'quiescing') {
        await advanceLifecycleAfterSwitchReceipt(operation._id.toString());
      }
      return existing;
    }
    if (!operation.active || operation.state !== 'quiescing') {
      throw new Error('Lifecycle receipt arrived after its switch closed');
    }
    const result = await PipelineLifecycleOperationModel.updateOne(
      {
        _id: operation._id,
        team: identity.teamId,
        stateVersion: operation.stateVersion,
        'denominator.receipts.gatewayId': { $ne: receipt.gatewayId },
      },
      { $push: { 'denominator.receipts': updated.receipts.at(-1) } },
      { runValidators: true },
    );
    if (result.modifiedCount !== 1) {
      const raced = await PipelineLifecycleOperationModel.findOne({
        _id: operation._id,
        team: identity.teamId,
      });
      const racedReceipt =
        raced == null
          ? undefined
          : asDenominator(raced.denominator).receipts.find(
              item => item.gatewayId === receipt.gatewayId,
            );
      if (racedReceipt == null || !sameSwitchReceipt(racedReceipt, receipt)) {
        throw new Error('Lifecycle receipt changed before durable commit');
      }
    }
    await advanceLifecycleAfterSwitchReceipt(operation._id.toString());
    return receipt;
  }

  async next(identity: LifecycleGatewayIdentity) {
    const operation = await PipelineLifecycleOperationModel.findOne(
      lifecycleGatewayFilter(identity),
    ).sort({ createdAt: 1 });
    if (operation == null)
      return (await nextFailureInventory(identity)) ?? nextRedrive(identity);
    const denominator = asDenominator(operation.denominator);
    if (
      denominator.receipts.some(
        item =>
          item.gatewayId === identity.gatewayId &&
          item.incarnation === identity.incarnation,
      )
    ) {
      return (await nextFailureInventory(identity)) ?? nextRedrive(identity);
    }
    const command = operation.commands
      .slice()
      .reverse()
      .find(
        item =>
          item.kind === 'quiesce' &&
          ['intent', 'issued', 'ambiguous'].includes(item.status),
      );
    if (command == null)
      return (await nextFailureInventory(identity)) ?? nextRedrive(identity);
    return lifecycleReceiptService.instruction({
      commandId: command.commandId,
      teamId: denominator.teamId,
      pipelineId: denominator.pipelineId,
      operationId: denominator.operationId,
      gatewayId: identity.gatewayId,
      incarnation: identity.incarnation,
      fenceEpoch: denominator.fenceEpoch,
      priorRevision: denominator.prior.revision,
    });
  }
}

export const lifecycleReceiptBridge = new MongoLifecycleReceiptBridge();
