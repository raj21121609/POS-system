// Branch operating settings, order terms, and cancellation quote logic (ported from tenant/settings.ts).

export type BranchSettings = {
  slotMinutes: number;
  maxPrepPoints: number;
  maxPickups: number;
  leadTimeMinutes: number;
  horizonDays: number;
  holdMinutes: number;
  graceMinutes: number;
  acceptingOrders: boolean;
  stockEnforcement: 'off' | 'warn' | 'block';
  taxBps: number;
  feePaise: number;
  cancelCutoffHours: number;
  cancelRefundPct: number;
  autoSurplusOffer: boolean;
  surplusDiscountPct: number;
  surplusOfferMinutes: number;
  cancellationPolicy: string;
  closedDates: string[];
  hours: Record<'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun', [string, string][]>;
};

export const DEFAULT_SETTINGS: BranchSettings = {
  slotMinutes: 15,
  maxPrepPoints: 10,
  maxPickups: 8,
  leadTimeMinutes: 10,
  horizonDays: 2,
  holdMinutes: 5,
  graceMinutes: 15,
  acceptingOrders: true,
  stockEnforcement: 'warn',
  taxBps: 0,
  feePaise: 0,
  cancelCutoffHours: 3,
  cancelRefundPct: 75,
  autoSurplusOffer: true,
  surplusDiscountPct: 30,
  surplusOfferMinutes: 60,
  cancellationPolicy: 'Online pre-orders can be cancelled up to 3 hours before pickup (75% refunded). No-shows are not refunded.',
  closedDates: [],
  hours: {
    mon: [['11:00', '22:30']], tue: [['11:00', '22:30']], wed: [['11:00', '22:30']],
    thu: [['11:00', '22:30']], fri: [['11:00', '22:30']], sat: [['11:00', '23:00']], sun: [['11:00', '23:00']],
  },
};

export function branchSettings(raw: unknown): BranchSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<BranchSettings>;
  return { ...DEFAULT_SETTINGS, ...s, hours: { ...DEFAULT_SETTINGS.hours, ...(s.hours ?? {}) } };
}

export function orderTerms(s: BranchSettings): string[] {
  const charge = 100 - s.cancelRefundPct;
  return [
    'Full payment online is required to confirm your order.',
    `Please collect your order within ${s.graceMinutes} minutes after your pickup window ends.`,
    'If you do not collect it in time, your order is marked "not collected" and the stall may sell it to another customer at a discounted price. The money for a not-collected order is not refunded.',
    s.cancelCutoffHours > 0
      ? `A pre-order can be cancelled online only until ${s.cancelCutoffHours} hour${s.cancelCutoffHours === 1 ? '' : 's'} before the start of your pickup time. You get ${s.cancelRefundPct}% of the amount back${charge > 0 ? `; the remaining ${charge}% is kept as a cancellation charge` : ''}.`
      : 'Paid orders cannot be cancelled online.',
    'After that, or once the kitchen has started cooking, the order cannot be cancelled.',
    'Refunds go back to the original payment method.',
    ...(s.cancellationPolicy && s.cancellationPolicy !== DEFAULT_SETTINGS.cancellationPolicy ? [s.cancellationPolicy] : []),
  ];
}

export function cancelQuote(s: BranchSettings, order: { status: string; pickup_start: string | Date; total_paise: number; surplus_offer_id?: string | null }, now = new Date()) {
  const until = new Date(new Date(order.pickup_start).getTime() - s.cancelCutoffHours * 3_600_000);
  const refundPaise = Math.round((order.total_paise * s.cancelRefundPct) / 100);
  const allowed = s.cancelCutoffHours > 0 && order.status === 'confirmed' && !order.surplus_offer_id && now <= until;
  return { allowed, until: until.toISOString(), refundPct: s.cancelRefundPct, refundPaise, chargePaise: order.total_paise - refundPaise };
}
