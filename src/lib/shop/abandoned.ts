import { and, eq, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/db";
import { drops, orderItems, orders, products, variants } from "@/db/schema";
import { absoluteUrl } from "@/lib/email/layout";
import { formatCents } from "./catalog";
import { emitEvent, tegoConfigured, upsertContact } from "./tego";

/**
 * Abandoned checkout → TEGO.
 *
 * Stripe expires an unpaid Checkout Session after the stock hold (30 minutes). If
 * the shopper typed an email on Stripe's page AND ticked Stripe's promotional-consent
 * box (consent_collection.promotions = "auto" on the session), we:
 *
 *  1. keep the email on the cancelled order (so /admin shows who it was),
 *  2. put them on House of Track's TEGO list with that consent, tagged
 *     `abandoned:<drop slug>`,
 *  3. raise `checkout_abandoned` on TEGO. A House of Track workflow there (trigger
 *     "External event: checkout_abandoned") waits, checks the contact still lacks
 *     `bought:<drop slug>` (notifyPaidOrder adds it on every paid order), and sends
 *     the "finish your order" email. Copy and timing are portal edits.
 *
 * No consent or no email = nothing is sent anywhere. Someone who already has a paid
 * order on this drop under that email is skipped too.
 *
 * The email links back to the product page with ?qty= (not Stripe's recovery URL): a
 * recovered Stripe session would skip our stock hold and arrive as a payment with no
 * pending order behind it.
 */
export const ABANDONED_EVENT = "checkout_abandoned";

export function boughtTag(dropSlug: string): string {
  return `bought:${dropSlug}`;
}

export function abandonedTag(dropSlug: string): string {
  return `abandoned:${dropSlug}`;
}

/** Did the shopper tick Stripe's promotional-consent box on this session? */
export function promoConsent(session: Stripe.Checkout.Session): boolean {
  return session.consent?.promotions === "opt_in";
}

export type AbandonDecision =
  | { send: false; reason: string }
  | { send: true; email: string };

/** Pure gate, so the rules can be tested without Stripe or a database. */
export function abandonDecision(input: { email: string | null | undefined; consent: boolean; alreadyBought: boolean }): AbandonDecision {
  const email = input.email?.trim().toLowerCase() ?? "";
  if (!email) return { send: false, reason: "no email on the session" };
  if (!input.consent) return { send: false, reason: "no promotional consent" };
  if (input.alreadyBought) return { send: false, reason: "already has a paid order on this drop" };
  return { send: true, email };
}

export async function notifyAbandoned(db: Db, session: Stripe.Checkout.Session): Promise<void> {
  const [o] = await db.select().from(orders).where(eq(orders.stripeSessionId, session.id));
  if (!o || o.status !== "cancelled") return;

  const rawEmail = session.customer_details?.email?.trim().toLowerCase() || null;
  // Worth keeping for /admin even without consent: it never leaves the shop database.
  if (rawEmail && !o.email) {
    await db.update(orders).set({ email: rawEmail, updatedAt: new Date() }).where(eq(orders.id, o.id));
  }

  const [paid] = rawEmail
    ? await db
        .select({ id: orders.id })
        .from(orders)
        .where(and(eq(orders.dropId, o.dropId), eq(orders.status, "paid"), sql`lower(${orders.email}) = ${rawEmail}`))
        .limit(1)
    : [];

  const decision = abandonDecision({ email: rawEmail, consent: promoConsent(session), alreadyBought: Boolean(paid) });
  if (!decision.send) {
    console.info(`[shop] ${o.number} expired; no abandoned-checkout email (${decision.reason})`);
    return;
  }
  if (!tegoConfigured()) {
    console.info(`[shop] ${o.number} expired; TEGO_API_KEY unset, no abandoned-checkout email`);
    return;
  }

  const [line] = await db
    .select({ qty: orderItems.qty, productName: orderItems.productName, productSlug: products.slug, images: products.images })
    .from(orderItems)
    .leftJoin(variants, eq(variants.id, orderItems.variantId))
    .leftJoin(products, eq(products.id, variants.productId))
    .where(eq(orderItems.orderId, o.id))
    .limit(1);
  const [d] = await db.select({ slug: drops.slug, title: drops.title }).from(drops).where(eq(drops.id, o.dropId));
  if (!line || !d) return;

  const name = session.customer_details?.name?.trim() ?? "";
  const firstName = name.split(/\s+/)[0] ?? "";
  const productUrl = absoluteUrl(`/shop/${line.productSlug ?? ""}${line.qty > 1 ? `?qty=${line.qty}` : ""}`);

  try {
    await upsertContact({
      email: decision.email,
      tags: [abandonedTag(d.slug)],
      ...(firstName ? { firstName } : {}),
      subscribed: true,
      customFields: {
        consentSource: "houseoftrack.media shop: Stripe checkout promotional consent",
        consentAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    // The event still goes: the workflow's own send creates the contact if needed.
    console.error(`[shop] ${o.number} abandoned contact failed:`, err instanceof Error ? err.message : err);
  }

  try {
    await emitEvent(ABANDONED_EVENT, {
      email: decision.email,
      firstName,
      orderNumber: o.number,
      dropSlug: d.slug,
      dropTitle: d.title,
      productName: line.productName,
      qty: line.qty,
      total: formatCents(o.totalCents),
      productUrl,
      imageUrl: line.images?.[0] ? absoluteUrl(line.images[0]) : "",
    });
    console.info(`[shop] ${o.number} expired; ${ABANDONED_EVENT} sent to TEGO`);
  } catch (err) {
    console.error(`[shop] ${o.number} ${ABANDONED_EVENT} failed:`, err instanceof Error ? err.message : err);
  }
}
