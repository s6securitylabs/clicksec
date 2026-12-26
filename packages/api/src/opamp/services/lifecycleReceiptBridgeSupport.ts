import type { SwitchReceipt } from '@/lifecycle/quiesceContract';

export type LifecycleCustomMessage = {
  capability: string;
  type: string;
  receipt?: unknown;
  data?: Buffer;
};

export type LifecycleGatewayIdentity = {
  teamId: string;
  gatewayId: string;
  incarnation: string;
};

export const lifecycleGatewayFilter = (identity: LifecycleGatewayIdentity) => ({
  team: identity.teamId,
  active: true,
  state: 'quiescing',
  'denominator.members': {
    $elemMatch: {
      gatewayId: identity.gatewayId,
      incarnation: identity.incarnation,
    },
  },
});

export const sameSwitchReceipt = (left: SwitchReceipt, right: SwitchReceipt) =>
  JSON.stringify(left) === JSON.stringify(right);
