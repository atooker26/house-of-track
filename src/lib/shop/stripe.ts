import Stripe from "stripe";

/**
 * Payments run on TEGO's platform Stripe account, the same setup as LB Mile and
 * Pyramid: `STRIPE_SECRET_KEY` is TEGO's key, and every charge is a destination
 * charge to House of Track's connected account (`STRIPE_CONNECTED_ACCOUNT_ID`).
 *
 * No connected account = no checkout. Money is never left sitting on TEGO's
 * platform account; the shop shows "Opening soon" instead (see checkoutOpen()).
 *
 * Production (`VERCEL_ENV=production`) charges only with a live key. Preview and
 * local dev charge only with a test key (`sk_test_…`), still as a destination
 * charge to the connected account. A live key on a preview does not open checkout,
 * so copying production's key there cannot take a real card.
 */

const PRODUCTION_HOSTS = new Set(["houseoftrack.media", "www.houseoftrack.media"]);

export type CheckoutEnv = {
  STRIPE_SECRET_KEY?: string;
  STRIPE_CONNECTED_ACCOUNT_ID?: string;
  VERCEL_ENV?: string;
};

export function stripeSecretMode(env: CheckoutEnv = process.env as CheckoutEnv): "missing" | "test" | "live" {
  const key = env.STRIPE_SECRET_KEY?.trim() ?? "";
  if (!key) return "missing";
  return key.startsWith("sk_test_") ? "test" : "live";
}

export function isProductionDeployment(env: CheckoutEnv = process.env as CheckoutEnv): boolean {
  return env.VERCEL_ENV === "production";
}

export function isProductionHost(host: string | null | undefined): boolean {
  const name = (host ?? "").split(",")[0]?.trim().split(":")[0]?.toLowerCase() ?? "";
  return PRODUCTION_HOSTS.has(name);
}

let _stripe: Stripe | undefined;

export function getStripe(): Stripe {
  if (!_stripe) {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) throw new Error("STRIPE_SECRET_KEY is not set");
    _stripe = new Stripe(secretKey, { typescript: true });
  }
  return _stripe;
}

export function connectedAccountId(env: CheckoutEnv = process.env as CheckoutEnv): string | null {
  const id = env.STRIPE_CONNECTED_ACCOUNT_ID?.trim() ?? "";
  return id.startsWith("acct_") ? id : null;
}

/**
 * Production: live key + connected account (unchanged).
 * Anywhere else: test key + connected account. Live keys stay shut off previews.
 */
export function checkoutOpen(env: CheckoutEnv = process.env as CheckoutEnv): boolean {
  const mode = stripeSecretMode(env);
  if (mode === "missing" || !connectedAccountId(env)) return false;
  if (isProductionDeployment(env)) return mode === "live";
  return mode === "test";
}

/** The public site never checks out on a test key, even if a preview is aliased onto it. */
export function checkoutOpenForRequest(host: string | null | undefined, env: CheckoutEnv = process.env as CheckoutEnv): boolean {
  if (isProductionHost(host)) return stripeSecretMode(env) === "live" && connectedAccountId(env) !== null;
  return checkoutOpen(env);
}

export function testModeCheckout(env: CheckoutEnv = process.env as CheckoutEnv): boolean {
  return checkoutOpen(env) && stripeSecretMode(env) === "test";
}

// Card statements read "TEGO LLC* HOUSEOFTRACK", never a bare "TEGO LLC": LB Mile
// had entries disputed as fraud by people who didn't recognise the TEGO name.
// Stripe allows 22 characters for prefix + "* " + suffix; "TEGO LLC* " is 10.
export const STATEMENT_DESCRIPTOR_SUFFIX = "HOUSEOFTRACK";
export const STATEMENT_DESCRIPTOR = `TEGO LLC* ${STATEMENT_DESCRIPTOR_SUFFIX}`;

// LB Mile's fee: TEGO's 1% plus Stripe's US card price (2.9% + 30¢), so the
// platform nets its 1% and the shop carries its own card costs. The charge lands
// on TEGO's platform account (destination charge), so Stripe bills TEGO.
export const PLATFORM_FEE_BPS = 100;
export const STRIPE_FEE_BPS = 290;
export const STRIPE_FEE_FIXED_CENTS = 30;

export function applicationFeeCents(totalChargeCents: number): number {
  if (totalChargeCents <= 0) return 0;
  const fee =
    Math.round((totalChargeCents * (PLATFORM_FEE_BPS + STRIPE_FEE_BPS)) / 10000) + STRIPE_FEE_FIXED_CENTS;
  return Math.min(fee, totalChargeCents);
}

/** Checkout sessions hold stock for this long, then Stripe expires them. Stripe's minimum is 30 minutes. */
export const CHECKOUT_HOLD_MINUTES = 30;

/**
 * Who Stripe Checkout names as the seller ("Pay House of Track" vs "Pay Tego LLC").
 *
 * Passing `on_behalf_of` makes House of Track's connected account the merchant of
 * record: its name and branding on Checkout and its name on card statements. TEGO
 * still takes the application fee. Same pattern as TEGO's invoice payments
 * (lib/documents/payments/pay.ts in the TEGO repo).
 *
 * It only works when that account's `card_payments` capability is active; otherwise
 * Stripe refuses the session and every checkout breaks. So we look it up first and
 * fall back to the plain destination charge (Checkout says Tego LLC, still works) on
 * anything but "active", including a failed lookup. Cached for 5 minutes.
 */
const SELLER_CACHE_MS = 5 * 60 * 1000;
let _seller: { account: string; ok: boolean; at: number } | undefined;

export async function canSellOnBehalfOf(account: string): Promise<boolean> {
  if (_seller && _seller.account === account && Date.now() - _seller.at < SELLER_CACHE_MS) return _seller.ok;
  let ok = false;
  try {
    const acct = await getStripe().accounts.retrieve(account);
    ok = acct.capabilities?.card_payments === "active";
    if (!ok) console.warn("[shop] seller name falls back to TEGO: card_payments is", acct.capabilities?.card_payments ?? "unset");
  } catch (err) {
    console.warn("[shop] seller lookup failed, falling back to TEGO", err instanceof Error ? err.message : err);
  }
  _seller = { account, ok, at: Date.now() };
  return ok;
}
