import { NextResponse, type NextRequest } from "next/server";
import type Stripe from "stripe";
import { z } from "zod";
import { getDb } from "@/db";
import { attachSession, createPendingOrder, MAX_QTY, releaseOrder, ShopError } from "@/lib/shop/orders";
import { chargeLine } from "@/lib/shop/discounts";
import {
  applicationFeeCents,
  CHECKOUT_HOLD_MINUTES,
  canSellOnBehalfOf,
  checkoutOpenForRequest,
  connectedAccountId,
  getStripe,
  STATEMENT_DESCRIPTOR_SUFFIX,
  testModeCheckout,
} from "@/lib/shop/stripe";

export const runtime = "nodejs";

const Body = z.object({
  variantId: z.number().int().positive(),
  qty: z.number().int().min(1).max(MAX_QTY),
  code: z.string().trim().max(40).optional(),
});

function siteUrl(req: NextRequest): string {
  const configured = process.env.SITE_URL?.trim();
  return (configured || req.nextUrl.origin).replace(/\/$/, "");
}

/** Absolute image URL for Stripe's checkout page, or nothing. */
function absoluteImage(base: string, src: string | null): string[] {
  if (!src) return [];
  if (/^https:\/\//.test(src)) return [src];
  return base.startsWith("https://") ? [`${base}${src.startsWith("/") ? "" : "/"}${src}`] : [];
}

/**
 * House of Track's look on Stripe's page: name, wordmark, cream background, indigo
 * button, Open Sans (the site's body font). `display_name` overrides the name at the
 * top even while the charge still runs as TEGO (see canSellOnBehalfOf); receipts and
 * card statements follow the seller, not this.
 * Images need a public https URL, so local dev (http) gets colors and name only.
 */
function brandingFor(base: string): Stripe.Checkout.SessionCreateParams.BrandingSettings {
  return {
    display_name: "House of Track",
    background_color: "#EDE9D8",
    button_color: "#4540BF",
    border_style: "rounded",
    font_family: "open_sans",
    ...(base.startsWith("https://") ? { logo: { type: "url", url: `${base}/assets/wordmark-navy.png` } } : {}),
  };
}

/**
 * Branding and the consent box are extras, so they must never cost a sale: if Stripe
 * refuses the session because of either, open the same session without both.
 */
async function createBranded(params: Stripe.Checkout.SessionCreateParams, base: string) {
  try {
    return await getStripe().checkout.sessions.create({ ...params, branding_settings: brandingFor(base) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (!/branding|consent|promotion/i.test(msg)) throw err;
    console.warn("[shop] checkout extras refused, opening without them:", msg);
    return getStripe().checkout.sessions.create({ ...params, consent_collection: undefined });
  }
}

const STATUS: Record<ShopError["code"], number> = {
  NOT_FOUND: 404,
  NOT_OPEN: 409,
  SOLD_OUT: 409,
  BAD_QTY: 400,
  BAD_CODE: 400,
};

export async function POST(req: NextRequest) {
  // No connected account = no checkout. Never take money onto TEGO's platform account.
  // The public host only charges with a live key. Previews charge only with a test key.
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  const destination = connectedAccountId();
  if (!checkoutOpenForRequest(host) || !destination) {
    return NextResponse.json({ error: { code: "NOT_OPEN", message: "The shop opens soon." } }, { status: 503 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: { code: "VALIDATION", message: "Pick a size and quantity." } }, { status: 400 });
  }

  const db = await getDb();
  let order;
  try {
    order = await createPendingOrder(db, { variantId: parsed.data.variantId, qty: parsed.data.qty, code: parsed.data.code });
  } catch (err) {
    if (err instanceof ShopError) {
      return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: STATUS[err.code] });
    }
    throw err;
  }

  const base = siteUrl(req);
  const line = chargeLine(order.subtotalCents, order.discountCents, order.qty);
  const collapsed = line.quantity !== order.qty;
  const name = collapsed
    ? `${order.productName} — ${order.variantLabel} × ${order.qty}`
    : `${order.productName} — ${order.variantLabel}`;
  // House of Track as the named seller when its account can take cards; otherwise TEGO (see canSellOnBehalfOf).
  const onBehalf = order.totalCents > 0 && (await canSellOnBehalfOf(destination));
  try {
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: "payment",
      line_items: [
        {
          quantity: line.quantity,
          price_data: {
            currency: "usd",
            unit_amount: line.unitAmount,
            product_data: {
              name,
              ...(order.discountCode ? { description: `Discount code ${order.discountCode}` } : {}),
              images: absoluteImage(base, order.productImage),
            },
          },
        },
      ],
      shipping_address_collection: { allowed_countries: ["US"] },
      shipping_options: [
        {
          shipping_rate_data: {
            type: "fixed_amount",
            display_name: order.shippingCents ? "Standard shipping" : "Free shipping",
            fixed_amount: { amount: order.shippingCents, currency: "usd" },
          },
        },
      ],
      phone_number_collection: { enabled: false },
      // Stripe's "send me updates" box (US shoppers). Ticked = the abandoned-checkout
      // email may go out if this session expires unpaid (lib/shop/abandoned.ts).
      consent_collection: { promotions: "auto" },
      client_reference_id: order.number,
      metadata: {
        site: "house-of-track",
        orderId: String(order.orderId),
        orderNumber: order.number,
        ...(order.discountCode ? { discountCode: order.discountCode, discountCents: String(order.discountCents) } : {}),
      },
      expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_HOLD_MINUTES * 60,
      success_url: `${base}/shop/thanks?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}/shop/${order.productSlug}`,
      // A fully discounted order (no shipping left either) has nothing to transfer.
      ...(order.totalCents > 0
        ? {
            payment_intent_data: {
              // As the seller, House of Track's own statement descriptor is used as is.
              ...(onBehalf ? { on_behalf_of: destination } : { statement_descriptor_suffix: STATEMENT_DESCRIPTOR_SUFFIX }),
              // Fee on the full charge (items + shipping − discount); no tax is collected yet.
              application_fee_amount: applicationFeeCents(order.totalCents),
              transfer_data: { destination },
              metadata: { site: "house-of-track", orderNumber: order.number },
            },
          }
        : {}),
    };
    const session = await createBranded(params, base);
    await attachSession(db, order.orderId, session.id);
    return NextResponse.json({ checkoutUrl: session.url });
  } catch (err) {
    // Give the units back right away rather than holding them for nothing.
    await releaseOrder(db, { orderId: order.orderId }).catch(() => {});
    const detail = err instanceof Error ? err.message : "";
    console.error("[shop] checkout session failed", detail);
    const hint =
      testModeCheckout() && /no such (destination|account)|connected account/i.test(detail)
        ? " That connected account isn't in Stripe test mode, so this preview can't charge it."
        : "";
    return NextResponse.json(
      { error: { code: "STRIPE", message: `Checkout couldn't start. Try again in a minute.${hint}` } },
      { status: 502 },
    );
  }
}
