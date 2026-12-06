/**
 * Stock + order state against a fresh in-memory PGlite (the real migrations).
 *   npx tsx scripts/test-stock.ts
 * No network, no Stripe. Exits non-zero on the first failed check.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { eq } from "drizzle-orm";
import { connectPglite, type Db } from "../src/db";
import { discountCodes, drops, orderAlertRecipients as alertTable, orders, products, variants } from "../src/db/schema";
import { orderAlertRecipients } from "../src/lib/shop/notify";
import { abandonDecision, notifyAbandoned } from "../src/lib/shop/abandoned";
import type Stripe from "stripe";
import { dropPhase, formatShipsBy, getCurrentDrop, runOf } from "../src/lib/shop/catalog";
import { assessDiscount, chargeLine, discountCentsFor, type DiscountRow } from "../src/lib/shop/discounts";
import { attachSession, completeOrder, createPendingOrder, onceForEvent, releaseOrder, ShopError } from "../src/lib/shop/orders";
import { applicationFeeCents, checkoutOpen, checkoutOpenForRequest, STATEMENT_DESCRIPTOR } from "../src/lib/shop/stripe";

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

async function seed(db: Db, stock: number | null, opts: { startsAt?: Date | null; status?: "live" | "closed" | "draft"; shippingCents?: number; priceCents?: number } = {}) {
  const [d] = await db
    .insert(drops)
    .values({
      slug: `d-${Math.random()}`,
      title: "T",
      status: opts.status ?? "live",
      startsAt: opts.startsAt ?? null,
      shippingCents: opts.shippingCents ?? 600,
    })
    .returning();
  const [p] = await db
    .insert(products)
    .values({ dropId: d.id, slug: `p-${Math.random()}`, name: "Hat", priceCents: opts.priceCents ?? 3800 })
    .returning();
  const [v] = await db
    .insert(variants)
    .values({ productId: p.id, label: "One size", sku: `S-${Math.random()}`, stockQty: stock })
    .returning();
  return { drop: d, product: p, variant: v };
}

async function counts(db: Db, id: number) {
  const [v] = await db.select().from(variants).where(eq(variants.id, id));
  return { reserved: v.reserved, sold: v.sold };
}

/** In-memory database that records every bound parameter. */
async function connectLogging(logQuery: (query: string, params: unknown[]) => void): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const db = drizzle(new PGlite(), { logger: { logQuery } });
  await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
  return db as unknown as Db;
}

async function errCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof ShopError ? e.code : `other:${(e as Error).message}`;
  }
}

async function main() {
  const db = await connectPglite(); // in-memory, migrated

  await check("statement descriptor fits Stripe's 22 chars", () => {
    assert.ok(STATEMENT_DESCRIPTOR.length <= 22, STATEMENT_DESCRIPTOR);
  });
  await check("a limited run counts made and left across sizes, net of held units", () => {
    assert.deepEqual(
      runOf([
        { stockQty: 30, sold: 10, reserved: 2 },
        { stockQty: 20, sold: 0, reserved: 0 },
      ]),
      { made: 50, left: 38 },
    );
  });

  await check("one print-to-order size means no run is shown", () => {
    assert.equal(runOf([{ stockQty: 30, sold: 0, reserved: 0 }, { stockQty: null, sold: 0, reserved: 0 }]), null);
  });

  await check("a ship-by date reads as its calendar day in any time zone", () => {
    assert.equal(formatShipsBy("2026-12-05"), "Dec 5");
  });

  await check("application fee = 1% + 2.9% + 30¢", () => {
    assert.equal(applicationFeeCents(4400), Math.round(4400 * 0.039) + 30);
    assert.equal(applicationFeeCents(0), 0);
  });

  await check("50 parallel buyers for 50 hats all get one; the 51st is sold out", async () => {
    const { variant } = await seed(db, 50);
    const results = await Promise.all(
      Array.from({ length: 60 }, () => errCode(createPendingOrder(db, { variantId: variant.id, qty: 1 }))),
    );
    assert.equal(results.filter((r) => r === "ok").length, 50);
    assert.equal(results.filter((r) => r === "SOLD_OUT").length, 10);
    assert.deepEqual(await counts(db, variant.id), { reserved: 50, sold: 0 });
  });

  await check("mixed quantities never exceed stock", async () => {
    const { variant } = await seed(db, 12);
    const qtys = [5, 5, 5, 3, 2, 1, 4];
    const results = await Promise.all(qtys.map((qty) => errCode(createPendingOrder(db, { variantId: variant.id, qty }))));
    const won = qtys.filter((_, i) => results[i] === "ok").reduce((a, b) => a + b, 0);
    const c = await counts(db, variant.id);
    assert.ok(won <= 12, `won ${won}`);
    assert.equal(c.reserved, won);
  });

  await check("expired checkout releases its units; a second release is a no-op", async () => {
    const { variant } = await seed(db, 2);
    const o = await createPendingOrder(db, { variantId: variant.id, qty: 2 });
    assert.equal(await errCode(createPendingOrder(db, { variantId: variant.id, qty: 1 })), "SOLD_OUT");
    await attachSession(db, o.orderId, "cs_test_expire");
    assert.equal(await releaseOrder(db, { sessionId: "cs_test_expire" }), true);
    assert.equal(await releaseOrder(db, { sessionId: "cs_test_expire" }), false);
    assert.deepEqual(await counts(db, variant.id), { reserved: 0, sold: 0 });
    assert.equal(await errCode(createPendingOrder(db, { variantId: variant.id, qty: 1 })), "ok");
  });

  await check("completed checkout moves reserved → sold once, even if Stripe re-sends the event", async () => {
    const { variant } = await seed(db, 5);
    const o = await createPendingOrder(db, { variantId: variant.id, qty: 3 });
    await attachSession(db, o.orderId, "cs_test_paid");
    const details = { email: "buyer@example.com", name: "A Buyer", shipping: null, paymentIntentId: "pi_1", totalCents: o.totalCents };
    const ev = { id: "evt_paid_1", type: "checkout.session.completed" };
    const first = await onceForEvent(db, ev, (tx) => completeOrder(tx, "cs_test_paid", details));
    const again = await onceForEvent(db, ev, (tx) => completeOrder(tx, "cs_test_paid", details));
    assert.equal(first.handled && first.result, o.orderId);
    assert.equal(again.handled, false);
    assert.deepEqual(await counts(db, variant.id), { reserved: 0, sold: 3 });
    const [row] = await db.select().from(orders).where(eq(orders.id, o.orderId));
    assert.equal(row.status, "paid");
    assert.equal(row.number, `HOT-${1000 + o.orderId}`);
    assert.equal(row.totalCents, 3 * 3800 + 600);
    // A late expiry for a paid order changes nothing.
    assert.equal(await releaseOrder(db, { sessionId: "cs_test_paid" }), false);
    assert.deepEqual(await counts(db, variant.id), { reserved: 0, sold: 3 });
  });

  await check("unlimited stock (null) always reserves", async () => {
    const { variant } = await seed(db, null);
    assert.equal(await errCode(createPendingOrder(db, { variantId: variant.id, qty: 5 })), "ok");
  });

  await check("the database refuses an oversell even without the guarded UPDATE", async () => {
    const { variant } = await seed(db, 1);
    await assert.rejects(db.update(variants).set({ reserved: 2 }).where(eq(variants.id, variant.id)));
  });

  await check("upcoming, closed and draft drops refuse checkout; bad qty is refused", async () => {
    const up = await seed(db, 5, { startsAt: new Date(Date.now() + 3600_000) });
    assert.equal(await errCode(createPendingOrder(db, { variantId: up.variant.id, qty: 1 })), "NOT_OPEN");
    const closed = await seed(db, 5, { status: "closed" });
    assert.equal(await errCode(createPendingOrder(db, { variantId: closed.variant.id, qty: 1 })), "NOT_OPEN");
    const draft = await seed(db, 5, { status: "draft" });
    assert.equal(await errCode(createPendingOrder(db, { variantId: draft.variant.id, qty: 1 })), "NOT_FOUND");
    assert.equal(await errCode(createPendingOrder(db, { variantId: up.variant.id, qty: 6 })), "BAD_QTY");
    assert.deepEqual(await counts(db, up.variant.id), { reserved: 0, sold: 0 });
  });

  await check("dropPhase reads status and window", () => {
    const now = new Date("2026-11-20T12:00:00Z");
    assert.equal(dropPhase({ status: "live", startsAt: null, endsAt: null }, now), "open");
    assert.equal(dropPhase({ status: "live", startsAt: new Date("2026-11-21T00:00:00Z"), endsAt: null }, now), "upcoming");
    assert.equal(dropPhase({ status: "live", startsAt: null, endsAt: new Date("2026-11-19T00:00:00Z") }, now), "ended");
    assert.equal(dropPhase({ status: "closed", startsAt: null, endsAt: null }, now), "ended");
  });

  await check("/shop shows a live drop over a closed one, never a draft", async () => {
    const fresh = await connectPglite();
    await seed(fresh, 5, { status: "draft" });
    assert.equal(await getCurrentDrop(fresh), null);
    const closed = await seed(fresh, 5, { status: "closed" });
    assert.equal((await getCurrentDrop(fresh))?.id, closed.drop.id);
    const live = await seed(fresh, 5, { status: "live" });
    assert.equal((await getCurrentDrop(fresh))?.id, live.drop.id);
  });

  await check("discount math: percent rounds half up, fixed amount cannot exceed the subtotal", () => {
    assert.equal(discountCentsFor(3800, { kind: "percent", percentOff: 100, amountOffCents: null }), 3800);
    assert.equal(discountCentsFor(3801, { kind: "percent", percentOff: 50, amountOffCents: null }), 1901);
    assert.equal(discountCentsFor(100, { kind: "percent", percentOff: 10, amountOffCents: null }), 10);
    assert.equal(discountCentsFor(3800, { kind: "fixed", percentOff: null, amountOffCents: 500 }), 500);
    assert.equal(discountCentsFor(3800, { kind: "fixed", percentOff: null, amountOffCents: 9000 }), 3800);
    assert.equal(discountCentsFor(0, { kind: "percent", percentOff: 100, amountOffCents: null }), 0);
    // Shipping is not part of the merchandise line Stripe is charged.
    assert.deepEqual(chargeLine(7600, 0, 2), { unitAmount: 3800, quantity: 2 });
    assert.deepEqual(chargeLine(100, 2, 3), { unitAmount: 98, quantity: 1 });
  });

  const baseRow = (over: Partial<DiscountRow> = {}): DiscountRow => ({
    id: 1,
    code: "SAVE",
    kind: "percent",
    percentOff: 20,
    amountOffCents: null,
    active: 1,
    expiresAt: null,
    usageLimit: null,
    timesUsed: 0,
    minSubtotalCents: null,
    ...over,
  });

  await check("discount validation rejects invalid, inactive, expired, over-limit, and below-minimum codes", () => {
    const now = new Date("2026-12-05T12:00:00Z");
    assert.equal(assessDiscount(null, 3800, now).ok, false);
    assert.equal((assessDiscount(null, 3800, now) as { reason: string }).reason, "invalid");
    assert.equal((assessDiscount(baseRow({ active: 0 }), 3800, now) as { reason: string }).reason, "inactive");
    assert.equal(
      (assessDiscount(baseRow({ expiresAt: new Date("2026-12-05T11:59:00Z") }), 3800, now) as { reason: string }).reason,
      "expired",
    );
    assert.equal((assessDiscount(baseRow({ usageLimit: 2, timesUsed: 2 }), 3800, now) as { reason: string }).reason, "over_limit");
    assert.equal((assessDiscount(baseRow({ minSubtotalCents: 5000 }), 3800, now) as { reason: string }).reason, "minimum");
    const ok = assessDiscount(baseRow({ expiresAt: new Date("2026-12-06T00:00:00Z"), usageLimit: 2, timesUsed: 1 }), 3800, now);
    assert.equal(ok.ok && ok.discountCents, 760);
  });

  await check("a valid code is stored on the order and comes off the item, not shipping", async () => {
    const { variant } = await seed(db, 5);
    const [code] = await db
      .insert(discountCodes)
      .values({ code: `HALF${variant.id}`, kind: "percent", percentOff: 50, active: 1 })
      .returning();
    const o = await createPendingOrder(db, { variantId: variant.id, qty: 2, code: ` half${variant.id} ` });
    assert.equal(o.discountCode, code.code);
    assert.equal(o.discountCents, 3800);
    assert.equal(o.subtotalCents, 7600);
    assert.equal(o.shippingCents, 600);
    assert.equal(o.totalCents, 4400);
    const [saved] = await db.select().from(orders).where(eq(orders.id, o.orderId));
    assert.equal(saved.discountCode, code.code);
    assert.equal(saved.discountCents, 3800);
    assert.equal(saved.totalCents, 4400);
    const [held] = await db.select().from(discountCodes).where(eq(discountCodes.id, code.id));
    assert.equal(held.timesUsed, 1);
  });

  await check("invalid, inactive, expired, over-limit, and minimum failures reserve nothing", async () => {
    const { variant } = await seed(db, 4);
    const [inactive] = await db
      .insert(discountCodes)
      .values({ code: `OFF${variant.id}`, kind: "fixed", amountOffCents: 500, active: 0 })
      .returning();
    const [expired] = await db
      .insert(discountCodes)
      .values({
        code: `OLD${variant.id}`,
        kind: "percent",
        percentOff: 10,
        active: 1,
        expiresAt: new Date(Date.now() - 60_000),
      })
      .returning();
    const [capped] = await db
      .insert(discountCodes)
      .values({ code: `ONE${variant.id}`, kind: "percent", percentOff: 100, active: 1, usageLimit: 1 })
      .returning();
    const [minny] = await db
      .insert(discountCodes)
      .values({ code: `MIN${variant.id}`, kind: "percent", percentOff: 10, active: 1, minSubtotalCents: 10000 })
      .returning();

    assert.equal(await errCode(createPendingOrder(db, { variantId: variant.id, qty: 1, code: "NOPE" })), "BAD_CODE");
    assert.equal(await errCode(createPendingOrder(db, { variantId: variant.id, qty: 1, code: inactive.code })), "BAD_CODE");
    assert.equal(await errCode(createPendingOrder(db, { variantId: variant.id, qty: 1, code: expired.code })), "BAD_CODE");
    assert.equal(await errCode(createPendingOrder(db, { variantId: variant.id, qty: 1, code: minny.code })), "BAD_CODE");
    const won = await createPendingOrder(db, { variantId: variant.id, qty: 1, code: capped.code });
    assert.equal(won.discountCents, 3800);
    assert.equal(won.totalCents, 600);
    assert.equal(await errCode(createPendingOrder(db, { variantId: variant.id, qty: 1, code: capped.code })), "BAD_CODE");
    assert.deepEqual(await counts(db, variant.id), { reserved: 1, sold: 0 });
    const [used] = await db.select().from(discountCodes).where(eq(discountCodes.id, capped.id));
    assert.equal(used.timesUsed, 1);
    // The failed attempts did not consume a use.
    for (const id of [inactive.id, expired.id, minny.id]) {
      const [row] = await db.select().from(discountCodes).where(eq(discountCodes.id, id));
      assert.equal(row.timesUsed, 0);
    }
  });

  await check("an expired checkout gives the discount use back; paying keeps it", async () => {
    const { variant } = await seed(db, 5);
    const [code] = await db
      .insert(discountCodes)
      .values({ code: `USE${variant.id}`, kind: "fixed", amountOffCents: 500, active: 1, usageLimit: 2 })
      .returning();
    const pending = await createPendingOrder(db, { variantId: variant.id, qty: 1, code: code.code });
    await attachSession(db, pending.orderId, `cs_disc_${variant.id}`);
    assert.equal(await releaseOrder(db, { sessionId: `cs_disc_${variant.id}` }), true);
    assert.equal(await releaseOrder(db, { sessionId: `cs_disc_${variant.id}` }), false);
    let [row] = await db.select().from(discountCodes).where(eq(discountCodes.id, code.id));
    assert.equal(row.timesUsed, 0);
    const paid = await createPendingOrder(db, { variantId: variant.id, qty: 1, code: code.code });
    await attachSession(db, paid.orderId, `cs_paid_${variant.id}`);
    await completeOrder(db, `cs_paid_${variant.id}`, {
      email: "buyer@example.com",
      name: "A Buyer",
      shipping: null,
      paymentIntentId: "pi_disc",
      totalCents: paid.totalCents,
    });
    [row] = await db.select().from(discountCodes).where(eq(discountCodes.id, code.id));
    assert.equal(row.timesUsed, 1);
    const [order] = await db.select().from(orders).where(eq(orders.id, paid.orderId));
    assert.equal(order.status, "paid");
    assert.equal(order.discountCents, 500);
    assert.equal(order.totalCents, 3800 - 500 + 600);
  });

  await check("two buyers cannot both take the last use of a code", async () => {
    const { variant } = await seed(db, 10);
    const [code] = await db
      .insert(discountCodes)
      .values({ code: `RACE${variant.id}`, kind: "percent", percentOff: 25, active: 1, usageLimit: 1 })
      .returning();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => errCode(createPendingOrder(db, { variantId: variant.id, qty: 1, code: code.code }))),
    );
    assert.equal(results.filter((r) => r === "ok").length, 1);
    assert.equal(results.filter((r) => r === "BAD_CODE").length, 5);
    const [row] = await db.select().from(discountCodes).where(eq(discountCodes.id, code.id));
    assert.equal(row.timesUsed, 1);
  });

  await check("checkout with a code never binds a raw Date", async () => {
    const seen: unknown[][] = [];
    const logged = await connectLogging((_query, params) => seen.push(params));
    const { variant } = await seed(logged, 5);
    const now = new Date("2026-12-05T22:08:04.478Z");
    const code = `DATE${variant.id}`;
    await logged.insert(discountCodes).values({
      code,
      kind: "percent",
      percentOff: 10,
      active: 1,
      expiresAt: new Date("2026-12-06T00:00:00Z"),
    });
    const order = await createPendingOrder(logged, { variantId: variant.id, qty: 1, code }, now);
    assert.equal(order.discountCode, code);
    assert.ok(seen.length > 0);
    for (const params of seen) {
      for (const p of params) {
        // postgres.js, after drizzle() swaps in a passthrough timestamptz serializer,
        // calls Buffer.byteLength on the value and throws if it is still a Date.
        assert.equal(p instanceof Date, false);
      }
    }
    assert.ok(seen.some((params) => params.includes(now.toISOString())));
  });

  await check("a discount that leaves under $0.50 is refused and holds nothing", async () => {
    const { variant } = await seed(db, 3, { shippingCents: 0, priceCents: 100 });
    const [code] = await db
      .insert(discountCodes)
      .values({ code: `TINY${variant.id}`, kind: "fixed", amountOffCents: 60, active: 1 })
      .returning();
    assert.equal(await errCode(createPendingOrder(db, { variantId: variant.id, qty: 1, code: code.code })), "BAD_CODE");
    assert.deepEqual(await counts(db, variant.id), { reserved: 0, sold: 0 });
    const [row] = await db.select().from(discountCodes).where(eq(discountCodes.id, code.id));
    assert.equal(row.timesUsed, 0);
  });

  await check("production checkout stays closed without a connected account, and a live key cannot charge a preview", () => {
    assert.equal(checkoutOpen({ STRIPE_SECRET_KEY: "sk_live_x", VERCEL_ENV: "production" }), false);
    assert.equal(
      checkoutOpen({ STRIPE_SECRET_KEY: "sk_live_x", STRIPE_CONNECTED_ACCOUNT_ID: "acct_live", VERCEL_ENV: "production" }),
      true,
    );
    assert.equal(
      checkoutOpen({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_CONNECTED_ACCOUNT_ID: "acct_test", VERCEL_ENV: "production" }),
      false,
    );
    assert.equal(
      checkoutOpen({ STRIPE_SECRET_KEY: "sk_live_x", STRIPE_CONNECTED_ACCOUNT_ID: "acct_live", VERCEL_ENV: "preview" }),
      false,
    );
    assert.equal(checkoutOpen({ STRIPE_SECRET_KEY: "sk_test_x", VERCEL_ENV: "preview" }), false);
    assert.equal(
      checkoutOpen({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_CONNECTED_ACCOUNT_ID: "not-an-account", VERCEL_ENV: "preview" }),
      false,
    );
    assert.equal(
      checkoutOpen({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_CONNECTED_ACCOUNT_ID: "acct_test", VERCEL_ENV: "preview" }),
      true,
    );
    assert.equal(
      checkoutOpenForRequest("www.houseoftrack.media", {
        STRIPE_SECRET_KEY: "sk_test_x",
        STRIPE_CONNECTED_ACCOUNT_ID: "acct_test",
        VERCEL_ENV: "preview",
      }),
      false,
    );
    assert.equal(
      checkoutOpenForRequest("www.houseoftrack.media", {
        STRIPE_SECRET_KEY: "sk_live_x",
        STRIPE_CONNECTED_ACCOUNT_ID: "acct_live",
        VERCEL_ENV: "production",
      }),
      true,
    );
  });

  await check("order alerts use the admin list, falling back to ORDER_ALERT_EMAILS only while it's empty", async () => {
    const fresh = await connectPglite();
    const prev = process.env.ORDER_ALERT_EMAILS;
    process.env.ORDER_ALERT_EMAILS = " Kirk@Example.com, not-an-email ,dave@example.com";
    try {
      assert.deepEqual(await orderAlertRecipients(fresh), ["kirk@example.com", "dave@example.com"]);
      await fresh.insert(alertTable).values({ email: "ribich@example.com" });
      assert.deepEqual(await orderAlertRecipients(fresh), ["ribich@example.com"]);
    } finally {
      if (prev === undefined) delete process.env.ORDER_ALERT_EMAILS;
      else process.env.ORDER_ALERT_EMAILS = prev;
    }
  });

  await check("abandoned checkout: email + consent required, buyers skipped", () => {
    assert.deepEqual(abandonDecision({ email: " A@B.co ", consent: true, alreadyBought: false }), { send: true, email: "a@b.co" });
    assert.equal(abandonDecision({ email: "a@b.co", consent: false, alreadyBought: false }).send, false);
    assert.equal(abandonDecision({ email: null, consent: true, alreadyBought: false }).send, false);
    assert.equal(abandonDecision({ email: "a@b.co", consent: true, alreadyBought: true }).send, false);
  });

  await check("abandoned checkout: expired session raises checkout_abandoned with a ?qty link, once, only with consent", async () => {
    const fresh = await connectPglite();
    const { variant } = await seed(fresh, 20);
    const sessionFor = (id: string, consent: "opt_in" | "opt_out" | null) =>
      ({ id, customer_details: { email: "Runner@Example.com", name: "Pat Runner" }, consent: consent ? { promotions: consent } : null }) as unknown as Stripe.Checkout.Session;

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const prevFetch = globalThis.fetch;
    const prevKey = process.env.TEGO_API_KEY;
    process.env.TEGO_API_KEY = "tego_test";
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    }) as typeof fetch;
    try {
      // Consent: contact + event, email kept on the order.
      const a = await createPendingOrder(fresh, { variantId: variant.id, qty: 3 });
      await attachSession(fresh, a.orderId, "cs_a");
      await releaseOrder(fresh, { sessionId: "cs_a" });
      await notifyAbandoned(fresh, sessionFor("cs_a", "opt_in"));
      const ev = calls.find((c) => c.url.endsWith("/api/v1/events"));
      assert.ok(ev, "event posted");
      assert.equal(ev.body.name, "checkout_abandoned");
      const data = ev.body.data as Record<string, unknown>;
      assert.equal(data.email, "runner@example.com");
      assert.equal(data.qty, 3);
      assert.match(String(data.productUrl), /\/shop\/[^?]+\?qty=3$/);
      assert.ok(!("name" in data), "data.name would be overwritten by TEGO");
      const contact = calls.find((c) => c.url.endsWith("/api/v1/contacts"));
      assert.equal(contact?.body.subscribed, true);
      const [row] = await fresh.select().from(orders).where(eq(orders.id, a.orderId));
      assert.equal(row.email, "runner@example.com");

      // No consent: nothing leaves the shop.
      calls.length = 0;
      const b = await createPendingOrder(fresh, { variantId: variant.id, qty: 1 });
      await attachSession(fresh, b.orderId, "cs_b");
      await releaseOrder(fresh, { sessionId: "cs_b" });
      await notifyAbandoned(fresh, sessionFor("cs_b", "opt_out"));
      assert.equal(calls.length, 0);

      // Already bought on this drop under that email: skipped.
      const c = await createPendingOrder(fresh, { variantId: variant.id, qty: 1 });
      await attachSession(fresh, c.orderId, "cs_c");
      await completeOrder(fresh, "cs_c", { email: "runner@example.com", name: null, shipping: null, paymentIntentId: "pi", totalCents: 4700 });
      const d2 = await createPendingOrder(fresh, { variantId: variant.id, qty: 1 });
      await attachSession(fresh, d2.orderId, "cs_d");
      await releaseOrder(fresh, { sessionId: "cs_d" });
      await notifyAbandoned(fresh, sessionFor("cs_d", "opt_in"));
      assert.equal(calls.length, 0);

      // A still-pending (not cancelled) order is never treated as abandoned.
      const e = await createPendingOrder(fresh, { variantId: variant.id, qty: 1 });
      await attachSession(fresh, e.orderId, "cs_e");
      await notifyAbandoned(fresh, sessionFor("cs_e", "opt_in"));
      assert.equal(calls.length, 0);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.TEGO_API_KEY;
      else process.env.TEGO_API_KEY = prevKey;
    }
  });

  console.log(`\n${passed} checks passed`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
