import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { discountCodes, drops, products, variants, type DiscountKind } from "@/db/schema";
import { dropPhase, formatCents } from "./catalog";

/**
 * Discount codes live in `discount_codes`. Checkout computes the cents here and
 * charges Stripe that amount. Stripe Coupons are not the source of truth: an
 * admin edit would have to be copied into Stripe, and the order total would
 * only be known after the webhook. One table keeps the pending order, the
 * charge, and the paid record on the same number.
 *
 * The discount comes off merchandise only. Shipping is unchanged. A use is held
 * at checkout and given back if the session expires or Stripe never opens.
 */

export const DISCOUNT_CODE_RE = /^[A-Z0-9-]{3,32}$/;

/** Stripe's minimum card charge. A discount may leave $0 (no card) or at least this. */
export const MIN_CARD_CENTS = 50;

export type DiscountRejection = "invalid" | "inactive" | "expired" | "over_limit" | "minimum" | "too_small";

export type DiscountShape = {
  kind: DiscountKind;
  percentOff: number | null;
  amountOffCents: number | null;
};

export type DiscountRow = DiscountShape & {
  id: number;
  code: string;
  active: number;
  expiresAt: Date | null;
  usageLimit: number | null;
  timesUsed: number;
  minSubtotalCents: number | null;
};

type Querier = {
  select: Db["select"];
  update: Db["update"];
};

export function normalizeDiscountCode(raw: string | null | undefined): string {
  return (raw ?? "").trim().toUpperCase().replace(/\s+/g, "");
}

/** Cents off the merchandise subtotal. Never more than the subtotal, never negative. */
export function discountCentsFor(subtotalCents: number, spec: DiscountShape): number {
  if (subtotalCents <= 0) return 0;
  if (spec.kind === "percent") {
    const pct = spec.percentOff ?? 0;
    const raw = Math.round((subtotalCents * pct) / 100);
    return Math.min(subtotalCents, Math.max(0, raw));
  }
  return Math.min(subtotalCents, Math.max(0, spec.amountOffCents ?? 0));
}

export function payableTotal(subtotalCents: number, shippingCents: number, discountCents: number): number {
  return subtotalCents + shippingCents - discountCents;
}

/** True when the discount leaves a charge Stripe will reject (between 1¢ and 49¢). */
export function discountLeavesUnpayableCharge(totalCents: number, discountCents: number): boolean {
  return discountCents > 0 && totalCents > 0 && totalCents < MIN_CARD_CENTS;
}

/**
 * How Stripe Checkout should price the merchandise. Unit amounts have to divide
 * evenly; otherwise the whole discounted subtotal is one line.
 */
export function chargeLine(
  subtotalCents: number,
  discountCents: number,
  qty: number,
): { unitAmount: number; quantity: number } {
  const merchandise = Math.max(0, subtotalCents - discountCents);
  if (qty > 0 && merchandise % qty === 0) return { unitAmount: merchandise / qty, quantity: qty };
  return { unitAmount: merchandise, quantity: 1 };
}

export type Assessment =
  | { ok: true; discountCents: number }
  | { ok: false; reason: DiscountRejection; minSubtotalCents?: number | null };

export function assessDiscount(row: DiscountRow | null, subtotalCents: number, now: Date): Assessment {
  if (!row) return { ok: false, reason: "invalid" };
  if (row.active !== 1) return { ok: false, reason: "inactive" };
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return { ok: false, reason: "expired" };
  if (row.usageLimit !== null && row.timesUsed >= row.usageLimit) return { ok: false, reason: "over_limit" };
  if (row.minSubtotalCents !== null && subtotalCents < row.minSubtotalCents) {
    return { ok: false, reason: "minimum", minSubtotalCents: row.minSubtotalCents };
  }
  return { ok: true, discountCents: discountCentsFor(subtotalCents, row) };
}

export function discountRejectionMessage(reason: DiscountRejection, minSubtotalCents?: number | null): string {
  switch (reason) {
    case "invalid":
      return "That code isn't valid.";
    case "inactive":
      return "That code is no longer active.";
    case "expired":
      return "That code has expired.";
    case "over_limit":
      return "That code has been used up.";
    case "minimum":
      return `That code needs at least ${formatCents(minSubtotalCents ?? 0)} of merchandise, before shipping.`;
    case "too_small":
      return "That code leaves under $0.50 to pay, which Stripe can't charge. It has to cover the whole order, or take less off.";
  }
}

export function discountAppliedMessage(
  code: string,
  discountCents: number,
  shippingCents: number,
  totalCents: number,
): string {
  if (totalCents === 0) return `${code} covers this order. You pay $0.`;
  const off = `${code} takes ${formatCents(discountCents)} off.`;
  if (shippingCents > 0) {
    return `${off} Shipping is still ${formatCents(shippingCents)}. You pay ${formatCents(totalCents)}.`;
  }
  return `${off} You pay ${formatCents(totalCents)}.`;
}

export type HoldResult =
  | { ok: true; id: number; code: string; discountCents: number }
  | { ok: false; message: string };

/** Reserve one use. The caller runs this inside the order transaction. */
export async function holdDiscount(tx: Querier, rawCode: string, subtotalCents: number, now: Date): Promise<HoldResult> {
  const code = normalizeDiscountCode(rawCode);
  if (!DISCOUNT_CODE_RE.test(code)) return { ok: false, message: discountRejectionMessage("invalid") };

  const [row] = await tx.select().from(discountCodes).where(eq(discountCodes.code, code));
  if (!row) return { ok: false, message: discountRejectionMessage("invalid") };
  const assessment = assessDiscount(row, subtotalCents, now);
  if (!assessment.ok) return { ok: false, message: discountRejectionMessage(assessment.reason, assessment.minSubtotalCents) };

  const held = await tx
    .update(discountCodes)
    .set({ timesUsed: sql`${discountCodes.timesUsed} + 1`, updatedAt: now })
    .where(
      and(
        eq(discountCodes.id, row.id),
        eq(discountCodes.active, 1),
        // Bind `now` through the timestamp column so the driver gets a string.
        // A Date inside sql`` hits postgres.js after Drizzle replaces the
        // timestamptz serializer with a passthrough, and Buffer.byteLength throws.
        or(isNull(discountCodes.expiresAt), gt(discountCodes.expiresAt, now)),
        sql`(${discountCodes.usageLimit} is null or ${discountCodes.timesUsed} < ${discountCodes.usageLimit})`,
      ),
    )
    .returning({ id: discountCodes.id, code: discountCodes.code });
  if (held.length === 0) {
    const [again] = await tx.select().from(discountCodes).where(eq(discountCodes.code, code));
    const second = assessDiscount(again ?? null, subtotalCents, now);
    const reason = second.ok ? "over_limit" : second.reason;
    return { ok: false, message: discountRejectionMessage(reason, second.ok ? null : second.minSubtotalCents) };
  }
  return { id: held[0].id, code: held[0].code, discountCents: assessment.discountCents, ok: true };
}

export async function releaseDiscountUse(tx: Querier, discountCodeId: number, now = new Date()): Promise<void> {
  await tx
    .update(discountCodes)
    .set({ timesUsed: sql`greatest(${discountCodes.timesUsed} - 1, 0)`, updatedAt: now })
    .where(eq(discountCodes.id, discountCodeId));
}

export type Merchandise =
  | { ok: true; subtotalCents: number; shippingCents: number }
  | { ok: false; code: "NOT_FOUND" | "NOT_OPEN"; message: string };

/** Price a variant the way checkout will, without reserving stock. */
export async function loadOpenMerchandise(db: Pick<Db, "select">, variantId: number, qty: number, now = new Date()): Promise<Merchandise> {
  const [row] = await db
    .select({ p: products, d: drops })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(drops, eq(drops.id, products.dropId))
    .where(eq(variants.id, variantId));
  if (!row || row.p.active !== 1 || row.d.status === "draft") {
    return { ok: false, code: "NOT_FOUND", message: "That item isn't in the shop." };
  }
  const phase = dropPhase(row.d, now);
  if (phase !== "open") {
    return {
      ok: false,
      code: "NOT_OPEN",
      message: phase === "upcoming" ? "This drop hasn't opened yet." : "This drop has ended.",
    };
  }
  return { ok: true, subtotalCents: row.p.priceCents * qty, shippingCents: row.d.shippingCents };
}
