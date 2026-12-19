// Branch operating rules. Every value here is a PDR §13 "open decision" with a
// sensible pilot default; the owner can change all of them in the dashboard.

export type Hours = Record<'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun', [string, string][]>;

export type BranchSettings = {
  acceptingOrders: boolean;      // manual "pause ordering" switch
  slotMinutes: number;           // pickup window length
  hours: Hours;                  // opening hours, branch-local time
  closedDates: string[];         // holidays (YYYY-MM-DD, branch-local)
  leadMinutes: number;           // min minutes between ordering and slot start
  horizonDays: number;           // how far ahead customers can book
  holdMinutes: number;           // unpaid reservation hold
  graceMinutes: number;          // no-show grace after pickup window end
  maxPrepPoints: number;         // default kitchen capacity per slot, in PLATES (each item counts as N plates, usually 1; drinks 0)
  maxPickups: number;            // default counter capacity per slot
  taxBps: number;                // tax in basis points (500 = 5%)
  feePaise: number;              // fixed convenience fee per order
  stockEnforcement: 'off' | 'warn' | 'block';
  walkinBuffer: Record<string, number>; // productId → planned extra units for walk-ins
  cancellationPolicy: string;
  surplusDiscountPct: number;    // default discount when re-selling a no-show order
  surplusOfferMinutes: number;   // how long a re-sale offer stays up (food freshness)
  autoOfferNoShows: boolean;     // put every no-show order on sale automatically
  cancelCutoffHours: number;     // customer may cancel a paid pre-order until this many hours before pickup
  cancelRefundPct: number;       // share of the payment refunded on such a cancellation (rest = cancellation charge)
};

const allDay: [string, string][] = [['11:00', '22:30']];

export const DEFAULT_SETTINGS: BranchSettings = {
  acceptingOrders: true,
  slotMinutes: 15,
  hours: { mon: allDay, tue: allDay, wed: allDay, thu: allDay, fri: allDay, sat: allDay, sun: allDay },
  closedDates: [],
  leadMinutes: 10,
  horizonDays: 2,
  holdMinutes: 5,
  graceMinutes: 15,
  maxPrepPoints: 10,
  maxPickups: 8,
  taxBps: 500,
  feePaise: 0,
  stockEnforcement: 'warn',
  walkinBuffer: {},
  surplusDiscountPct: 30,
  surplusOfferMinutes: 60,
  autoOfferNoShows: true,
  cancelCutoffHours: 3,
  cancelRefundPct: 75,
  cancellationPolicy:
    'Orders are prepared fresh for your pickup window. Refunds go back to the original payment method.',
};

export function branchSettings(raw: unknown): BranchSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<BranchSettings>;
  return { ...DEFAULT_SETTINGS, ...s, hours: { ...DEFAULT_SETTINGS.hours, ...(s.hours ?? {}) } };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Validate a partial settings patch from the owner. Returns the cleaned patch. */
export function validateSettingsPatch(p: Record<string, unknown>): Partial<BranchSettings> {
  const out: Record<string, unknown> = {};
  const intIn = (k: string, min: number, max: number) => {
    if (p[k] === undefined) return;
    const v = Number(p[k]);
    if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${k} must be an integer ${min}-${max}`);
    out[k] = v;
  };
  intIn('slotMinutes', 5, 120);
  intIn('leadMinutes', 0, 240);
  intIn('horizonDays', 0, 14);
  intIn('holdMinutes', 1, 30);
  intIn('graceMinutes', 0, 240);
  intIn('maxPrepPoints', 0, 10000);
  intIn('maxPickups', 0, 1000);
  intIn('taxBps', 0, 2800);
  intIn('feePaise', 0, 100000);
  intIn('surplusDiscountPct', 0, 90);
  intIn('surplusOfferMinutes', 10, 720);
  intIn('cancelCutoffHours', 0, 72);
  intIn('cancelRefundPct', 0, 100);
  if (p.autoOfferNoShows !== undefined) out.autoOfferNoShows = !!p.autoOfferNoShows;
  if (p.acceptingOrders !== undefined) out.acceptingOrders = !!p.acceptingOrders;
  if (p.stockEnforcement !== undefined) {
    if (!['off', 'warn', 'block'].includes(p.stockEnforcement as string)) throw new Error('stockEnforcement must be off|warn|block');
    out.stockEnforcement = p.stockEnforcement;
  }
  if (p.closedDates !== undefined) {
    if (!Array.isArray(p.closedDates) || !p.closedDates.every((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))
      throw new Error('closedDates must be YYYY-MM-DD strings');
    out.closedDates = p.closedDates;
  }
  if (p.hours !== undefined) {
    const h = p.hours as Record<string, unknown>;
    for (const [day, ranges] of Object.entries(h ?? {})) {
      if (!['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].includes(day)) throw new Error(`Unknown day ${day}`);
      if (!Array.isArray(ranges) || !ranges.every((r) => Array.isArray(r) && r.length === 2 && HHMM.test(r[0]) && HHMM.test(r[1]) && r[0] < r[1]))
        throw new Error(`hours.${day} must be a list of ["HH:MM","HH:MM"] ranges`);
    }
    out.hours = h;
  }
  if (p.walkinBuffer !== undefined) {
    const wb = p.walkinBuffer as Record<string, unknown>;
    if (typeof wb !== 'object' || wb === null || !Object.values(wb).every((v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1000))
      throw new Error('walkinBuffer must map productId → whole units');
    out.walkinBuffer = wb;
  }
  if (p.cancellationPolicy !== undefined) {
    if (typeof p.cancellationPolicy !== 'string' || p.cancellationPolicy.length > 1000) throw new Error('cancellationPolicy too long');
    out.cancellationPolicy = p.cancellationPolicy;
  }
  return out as Partial<BranchSettings>;
}

/** Customer terms shown at checkout and on the order page, built from the live settings. */
export function orderTerms(s: BranchSettings): string[] {
  const charge = 100 - s.cancelRefundPct;
  return [
    'Full payment online is required to confirm your order.',
    `Please collect your order within ${s.graceMinutes} minutes after your pickup window ends.`,
    'If you do not collect it in time, your order is marked "not collected" and the stall may sell it to another customer at a discounted price. The money for a not-collected order is not refunded.',
    s.cancelCutoffHours > 0
      ? `A pre-order can be cancelled online only until ${s.cancelCutoffHours} hour${s.cancelCutoffHours === 1 ? '' : 's'} before the start of your pickup time. You get ${s.cancelRefundPct}% of the amount back${charge > 0 ? `; the remaining ${charge}% is kept as a cancellation charge` : ''}.`
      : 'Paid orders cannot be cancelled online.',
    `After that, or once the kitchen has started cooking, the order cannot be cancelled.`,
    'Refunds go back to the original payment method.',
    ...(s.cancellationPolicy && s.cancellationPolicy !== DEFAULT_SETTINGS.cancellationPolicy ? [s.cancellationPolicy] : []),
  ];
}

/** Can the customer still cancel this paid order, and how much comes back? */
export function cancelQuote(s: BranchSettings, o: { status: string; pickup_start: string | Date; total_paise: number; surplus_offer_id?: string | null }, now = new Date()) {
  const until = new Date(new Date(o.pickup_start).getTime() - s.cancelCutoffHours * 3_600_000);
  const refundPaise = Math.round((o.total_paise * s.cancelRefundPct) / 100);
  const allowed = s.cancelCutoffHours > 0 && o.status === 'confirmed' && !o.surplus_offer_id && now <= until;
  return { allowed, until: until.toISOString(), refundPct: s.cancelRefundPct, refundPaise, chargePaise: o.total_paise - refundPaise };
}
