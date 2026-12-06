# House of Track shop

`/shop` sells limited drops. Buy goes straight to Stripe Checkout (one item per
order, no cart), stock is held while the buyer pays, and Pyramid Printing ships.

- `/shop`: the current drop (newest `live`, else newest `closed`; drafts never show),
  a countdown before `starts_at`, sold-out states, and the newsletter signup.
- `/shop/<product>`: photos, size picker, quantity (max 5), Buy now. "Limited run of N ·
  M left" when every size has a count. The drop's ships-by date and policy line. When it
  can't be bought (not open, checkout off, sold out): "Email me when it drops", which
  makes the address a TEGO contact tagged `shop-notify` + `drop:<slug>`. Shared links
  show the product's cover photo.
- `/shop/thanks?session_id=…`: the order (noindex).
- `POST /api/shop/checkout`, `POST /api/shop/webhook` (Stripe).

While `COMING_SOON=1`, the gate in `src/proxy.ts` lets `OPEN_PATHS` (`/shop` and
everything under it) through and keeps the rest of the site dark. `/creatives` and
`/gallery` get added to that list when they launch.

## How money moves

TEGO's platform Stripe account (`STRIPE_SECRET_KEY`) takes the payment as a
**destination charge** to House of Track's connected account
(`STRIPE_CONNECTED_ACCOUNT_ID`). TEGO keeps an application fee of 1% + 2.9% + 30¢
(LB Mile's formula), so House of Track carries its own card costs.

**Who the seller is (2026-12-05, #36).** The charge adds `on_behalf_of` = the connected
account, so House of Track is the merchant of record: its name on receipts and card
statements, and Stripe's page names it. That only works while the account's
`card_payments` capability is `active`, so `canSellOnBehalfOf` (`src/lib/shop/stripe.ts`)
checks it first (cached 5 minutes). Any other status, or a failed lookup, falls back to
the plain destination charge (TEGO named, statement `TEGO LLC* HOUSEOFTRACK`) and logs
`[shop] seller name falls back to TEGO`. A $0 order has no payment and is unaffected.

**Fees with `on_behalf_of`.** Stripe bills the processing fee to TEGO's platform
account, not the connected account. Stripe sends a "Review connected account fees
setup" health email about this (first one 2026-12-05). It needs no action: the
application fee already includes Stripe's 2.9% + 30¢, so TEGO nets its 1%. Example:
$47 order, Stripe fee about $1.66, application fee about $2.13, House of Track
receives about $44.87. Don't switch to direct charges to silence the email: House of
Track would then carry refunds and disputes, and the fee model changes. Buyers don't
pay a separate processing fee. If costs matter, raise the price instead. Card
surcharges have card-network rules, aren't allowed on debit cards, and are banned in
some states.

**What Stripe's page looks like (#38).** Every session sends `branding_settings`:
display name "House of Track", the wordmark (`/assets/wordmark-navy.png`, https only),
cream background, indigo button, Open Sans, rounded corners. The display name shows
even when the seller falls back to TEGO. If Stripe refuses a session because of
branding, it opens the same session without it (`[shop] checkout branding refused`).
Receipts and statements follow the seller, not this.

**No connected account = no checkout.** Without `STRIPE_CONNECTED_ACCOUNT_ID` the
pages show "Opening soon" and the API refuses with 503. Money never sits on TEGO's
platform account.

**Production vs preview.** `VERCEL_ENV=production` charges only when the key is live
(`sk_live_…`) and the connected account is set. Preview and local dev charge only
when the key is a test key (`sk_test_…`) and the connected account is set. A live
key on a preview does not open checkout, and the public host (`houseoftrack.media`)
never checks out on a test key. The charge is still a destination charge to
`STRIPE_CONNECTED_ACCOUNT_ID`. A live-mode account id does not exist in Stripe test
mode: if session creation says the account isn't there, the preview needs the
test-mode connected account id (Stripe Dashboard, test data on, Connect).

## Discount codes

`discount_codes` (PR #35, migration `0005_discount_codes`) is the source of truth, not Stripe
Coupons or Promotion Codes. Checkout computes the discount on the server and sends
Stripe the discounted merchandise amount. A Stripe coupon would have to be kept in
sync with every admin edit, and the order total would only be known after the
webhook. One table means the pending order, the Checkout charge, and the paid row
all carry the same code and the same cents.

A code is percent (1–100) or a fixed amount off the **merchandise subtotal**.
Shipping is not discounted. Optional expiry, usage limit, and minimum subtotal.
`times_used` goes up when checkout starts and back down if the session expires or
Stripe never opens; a paid order keeps the use. The code text and `discount_cents`
are copied onto the order. The browser can show a quote (`POST /api/shop/discount`)
but checkout ignores any price the browser sends and runs the same checks again.
Invalid, inactive, expired, used-up, below the minimum, and a remainder under
Stripe's $0.50 minimum (unless the total is $0) are refused before stock is held.

Admins create, edit, and disable codes at `/admin/discounts`. Disabling stops new
uses. Orders already placed keep the code they used.

Local seed (`npm run db:seed:dev`) inserts **TRACKTEST**: 100% off the item, limit 5
uses, no expiry, no minimum. It is not inserted by the migration. Create that same
code in `/admin/discounts` on the database the preview uses, and disable it before
live checkout is turned on. With the seeded drop, shipping is still $6, so the test
charge is shipping only.

Shipping is a flat US rate per drop (`drops.shipping_cents`). **No sales tax is
collected yet** (see Open questions).

## Stock

`variants.stock_qty` (null = unlimited), `reserved`, `sold`. Checkout reserves with
one conditional `UPDATE … WHERE stock_qty - sold - reserved >= qty`, and a CHECK
constraint refuses any oversell underneath it. The Stripe session expires after 30
minutes: `checkout.session.expired` puts the units back, `checkout.session.completed`
moves them from reserved to sold and marks the order paid. Each Stripe event id is
handled once (`processed_stripe_events`). Orders are numbered `HOT-1001`, `HOT-1002`, …

## Signups → TEGO contacts

`/api/join` forwards every form to TEGO's submissions inbox. The two "email me" forms
also become TEGO email contacts through `POST /api/v1/contacts` (the site key needs
`contacts:write`, added 2026-11-13): the newsletter (tag `newsletter`) and drop notify
(tags `shop-notify`, `drop:<slug>`), each with `consentSource` + `consentAt`. A drop's
launch email in TEGO targets `drop:<slug>`.

**Sold-out waitlist (#37).** Once a product is sold out, its page shows "Email me if more
come in". Those signups also get `waitlist`, `waitlist:<product-slug>` and, when the
product has more than one size, `waitlist-size:<product>:<size>` from an optional size
picker. To count demand for a restock, filter TEGO contacts by `waitlist:<product-slug>`.
The Space submission records `waitlist: sold out`, and the consent source says
"sold-out waitlist". The creative/athlete join forms don't become
email contacts: joining the roster isn't asking for marketing email.

The pre-site list (7 contacts exported from the old GoHighLevel sub-account on
2026-07-30, before GHL deleted it) was imported into TEGO on 2026-11-26, tagged
`ghl-import` + `legacy-2026`. They are **not** on `newsletter`: the export holds no record
of email consent. Two that look like bot signups are also tagged `suspect-bot` and
flagged as bots, so sends skip them.

Every signup form, the paid-order page and the main CTAs also report conversions to TEGO
(channel attribution): see docs/ATTRIBUTION.md.

## After payment

Best-effort, after the response. The webhook calls `notifyPaidOrder`
(`src/lib/shop/notify.ts`). A failure is logged and never fails the webhook. With no
`TEGO_API_KEY`, nothing is sent and the log says so.

1. Receipt to the buyer. `sendEmail` posts TEGO `POST /api/v1/email/send` and does not
   set From. TEGO sends from the account's identity, `hello@houseoftrack.media`. The
   receipt includes the drop's ships-by date when one is set.
2. A "New order" email from this app, one send per address in /admin → Settings
   (fallback `ORDER_ALERT_EMAILS`), reply-to the buyer. That is the loop in
   `notifyPaidOrder`.
3. The sale on the buyer's TEGO contact. `recordPurchase` (`src/lib/shop/tego.ts`)
   posts `POST /api/v1/purchases` with externalId `house-of-track-shop:<order number>`,
   source `api`, status `paid`. TEGO then emails the client's order-alert list ("Who
   hears about a new order" on Email → Brands & addresses, and the same card on the
   operator billing page). An empty list goes to the account owner. That list is not
   the shop's Settings table.

Shop sends use an `Idempotency-Key` per order and recipient, so a re-sent webhook
never mails twice. `recordPurchase` does not send `fulfillment` yet, so TEGO's alert
has the order number, amount, summary and buyer email, and no ship-to.

**Follow-up.** Pass a `fulfillment` object (`shipTo`, `items`, `orderUrl`) to
`recordPurchase`, then remove the local alert loop in `notifyPaidOrder`. TEGO already
sends the alert. `orderUrl` has to be `https` on `houseoftrack.media` or
`www.houseoftrack.media`. While both paths run, an address on both lists gets the
same order twice. Receipts and the shipped email stay on the shop.

**Who gets alerts today (2026-12-05).** TEGO's order-alert list for House of Track is
empty, so TEGO's alert goes to the account owner, David Ribich (houseoftrackpodcast@).
For HOT-1003 it arrived and was opened. The shop's /admin → Settings list holds **only
David Fuller**, so he gets the shop's alert, which includes the ship-to. No address is on
both lists, so nobody gets an order twice. To add someone, put them on exactly one list.
Never add the account owner to Settings, since they already get TEGO's alert.

## Abandoned checkout

When a checkout expires unpaid (the 30-minute stock hold), the shop can hand the
shopper to TEGO for a "finish your order" email. Code: `src/lib/shop/abandoned.ts`.

- **Who gets it.** Only a shopper who typed an email on Stripe's page **and** ticked
  Stripe's promotional-consent box (`consent_collection.promotions: "auto"`, US
  shoppers). No consent or no email = nothing leaves the shop. Someone with a paid
  order on the same drop under that email is skipped. The email is still kept on the
  cancelled order so `/admin` shows who it was.
- **What the shop sends TEGO.** The contact (subscribed, with the Stripe consent
  stamped, tagged `abandoned:<drop slug>`) and the event `checkout_abandoned` with
  `data`: `email`, `firstName`, `orderNumber`, `dropSlug`, `dropTitle`, `productName`,
  `qty`, `total`, `productUrl`, `imageUrl`. Needs `events:write` on the TEGO key.
  Never put a `name` field in event data: TEGO overwrites it with the event name.
- **Buyers are tagged `bought:<drop slug>`** on every paid order (on file only, not
  subscribed, unless they ticked the consent box).
- **The email lives in TEGO.** House of Track workflow, trigger *External event*
  `checkout_abandoned` → delay → condition *lacks tag* `bought:<drop slug>` → send
  template email (`{{data.productUrl}}`, `{{data.qty}}` …). The tag value in that
  condition is per drop: **change it when the next drop opens.** No discount.
- **The link is our product page with `?qty=`**, never Stripe's recovery URL: a
  recovered Stripe session would skip the stock hold and arrive as a payment with no
  pending order behind it.
- **Status (2026-12-06): live.** TEGO flow "House of Track — abandoned checkout" is
  Active (wait 60m, condition `bought:hot-corduroy-hat`), the key has `events:write`.
  Still unproven: let one real checkout expire with the consent box ticked and confirm
  the event reaches TEGO.

## Brand

From `src/app/globals.css`: cream `#EDE9D8`, ink `#2B2928`, indigo `#4540BF`, navy
`#0D112D` (`--navy-900`). Display is Galantic (`src/fonts/Galantic-Regular.otf`) with
an Arial Narrow fallback (`--font-display`). Body is Open Sans (`--font-body`).
`src/app/layout.tsx` loads Open Sans with `next/font`.

Shop emails (`src/lib/email/layout.ts`) reuse cream, ink and indigo, in
Helvetica/Arial. The footer is the tagline and houseoftrack.media. It does not print
a street address. Marketing mail prints `{{account.address}}`. That address is the
House of Track PO box, never a personal home address, and it does not belong in this
repo.

## Environment variables

| Name | What |
| --- | --- |
| `DATABASE_URL` | Supabase transaction pooler (:6543). App runtime. |
| `POSTGRES_URL_NON_POOLING` | Supabase session pooler (:5432). Migrations only. |
| `STRIPE_SECRET_KEY` | TEGO's platform secret key. Production: live key. Preview: test key (`sk_test_…`). |
| `STRIPE_CONNECTED_ACCOUNT_ID` | House of Track's connected account (`acct_…`). Unset = checkout off. Must be an account in the same Stripe mode as the key. |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of the endpoint below. Preview needs the test-mode endpoint's secret. |
| `TEGO_API_KEY` | House of Track's TEGO API key, scopes `email:send` + `purchases:write` + `contacts:write`. |
| `TEGO_ACCOUNT_ID` | Only if the key is an admin key; an account-bound key doesn't need it. |
| `TEGO_API_URL` | Optional, defaults to `https://www.tegomarketing.com`. |
| `ORDER_ALERT_EMAILS` | Optional fallback for this app's own alert loop, used only while /admin → Settings is empty (the first add there copies it in). TEGO's order-alert list is separate. |
| `SITE_URL` | Optional; Stripe return URLs. Defaults to the request's origin. |

Values live in Vercel only. **This repo is public: never put a key, account id or
address in a file here.**

## Local development

    npm run db:seed:dev        # .pglite/ with "Drop 01 — Corduroy Hat", 50 units (stand-in price + photos)
    npm run dev                # no DATABASE_URL → PGlite at .pglite/
    npm run test:shop          # stock + order state on in-memory PGlite

PGlite locks its directory: stop `next dev` before running a script against it.
`npm run db:seed:dev -- --upcoming` seeds a drop that opens in 3 days (countdown).

## Launch checklist

Status 2026-11-26: the coming-soon gate is down and the whole site is public. Steps 1
(email), 2 (TEGO API key), 4 (database) and 5 (Stripe webhook) are done; the shop pages are
live with checkout off. A test drop ("TEST Drop 01 — Hat") sits in Draft: delete or replace it when
the real drop is set up.
The admin is live too (docs/ADMIN.md), including Discounts and Settings. Settings is the
shop's own alert list. It holds only David Fuller (see After payment).
As of 2026-12-05 the connected account is on Production, migration `0005` is applied, and
Drop 01 (Hot Hat, $40, shipping $7) is `live` with an open time of 3:00pm Pacific that day.
The next production deploy is what turns checkout on. Launch day: checkout went on with
#35 + 8b735bb (discount crash fix). Aidan's TRACKTEST order HOT-1003 ($7) passed end
to end (paid, receipt, TEGO purchase, TEGO alert). The open time was moved back to
3:00pm Pacific after that test. TRACKTEST is a 100% code: disable it once testing is
done.

Production env vars set as of 2026-11-11: `DATABASE_URL`, `POSTGRES_URL_NON_POOLING`,
`TEGO_API_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
`SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_TEGO_WIDGET_KEY`, `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`. `STRIPE_CONNECTED_ACCOUNT_ID` is set on Production and on
Preview (2026-12-05), to House of Track's connected account. The next production
deploy charges live cards. Preview still charges only with a test key. TEGO emails
new orders to the client's order-alert list, not from an env var. The shop's
Settings list is the older loop. It holds only addresses that aren't on TEGO's list
(see After payment).

## Test purchase on a preview

`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are Production-only (the live key and
the live webhook). Production `STRIPE_CONNECTED_ACCOUNT_ID` is set, so a production
deploy charges for real. A preview still needs its own test key.

Set these on the Vercel **Preview** environment (names only; not Production):

| Name | What to put there |
| --- | --- |
| `STRIPE_SECRET_KEY` | TEGO platform **test** secret (`sk_test_…`). Preview does not inherit the live key. |
| `STRIPE_CONNECTED_ACCOUNT_ID` | Set on Preview and on Production. If Stripe says the account isn't in test mode, the Preview value needs the test-mode account id. Production keeps the live account. |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of a **test-mode** webhook endpoint whose URL is `https://<preview-host>/api/shop/webhook` and whose events are `checkout.session.completed` and `checkout.session.expired`. |
| `DATABASE_URL` | The shop database. It is Production-only today, so Preview has no database until this is set. Pointing it at production writes the test order into the live order list. |
| `NEXT_PUBLIC_SUPABASE_URL` | Same project URL as Production, or Preview admin login cannot start. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Same publishable key as Production. |

Redeploy the preview after the variables exist. Then:

1. Migration `0005_discount_codes` is already applied on the House of Track database (2026-12-05). A new database still needs `POSTGRES_URL_NON_POOLING=… npm run db:migrate` from this branch.
2. In `/admin/discounts` on that database, create **TRACKTEST**: percent, 100, active, usage limit 5, no expiry, no minimum. Disable it before live checkout.
3. The drop being purchased has to be `live` and open. A draft test drop stays hidden. Setting it live on a shared production database also lists it on the public shop, where checkout stays "Opening soon".
4. Open the preview `/shop/<product>`, enter `TRACKTEST`, Apply (the line should say what comes off and what is left, including shipping), then Buy now.
5. On Stripe use card `4242 4242 4242 4242`, any future date, any CVC, any ZIP. 100% off covers the item only, so shipping is still charged in test mode.
6. The success page is `/shop/thanks`. After the test webhook arrives, `/admin/orders` shows the order paid, with the code and discount amount, and stock moves from held to sold. Refund from the order page (the charge is a destination charge, so the existing refund applies).

Without the webhook secret pointed at that preview, Stripe can take the test payment and the order stays pending with stock held.

On the **existing** House of Track client account in TEGO (already linked to the
house-of-track Space, with its email account set up):

1. **Email (done 2026-11-26):** houseoftrack.media's DNS is now TEGO's Cloudflare zone
   (nameservers moved off the GoHighLevel-held account). The 3 SES DKIM CNAMEs resolve and
   the sending domain is **verified** in TEGO. A root MX (`10
   inbound-smtp.us-east-1.amazonaws.com`) routes mail for the domain into SES, and
   `hello@houseoftrack.media` is a receiving address on the Receiving card in TEGO (Client
   workspace → Email → Billing), so replies land in TEGO Conversations. The email
   account sends **from hello@houseoftrack.media** again (it used
   houseoftrack@inbox.tegomarketing.com 2026-11-13 → 11-26 while the domain was
   unverified; that address still receives). The two MX records on the `email.`
   subdomain are GoHighLevel/Mailgun leftovers and don't affect the root domain.
   **Before the first marketing send:** the footer's `{{account.address}}` is the
   mailing address (required by law). Use the House of Track PO box, never a personal
   home address, and do not put that address in this repo. As of 2026-12-05 the field
   was still blank. Templates "Welcome —
   new subscriber" and "Drop launch — notify list" are in TEGO (Email → Templates) with
   `[EDIT: …]` placeholders waiting on House of Track's copy.
   **Email billing:** campaigns (welcome, drop launch, newsletters) draw from House of
   Track's prepaid email wallet in TEGO ($2.70 per 1,000 sends). As of 2026-11-26 it is
   empty with no card, so campaigns can't send. House of Track pays: the owner adds a
   card in their TEGO portal (Account → Billing & usage), then TEGO turns on
   auto-recharge (Client workspace → Email → Billing). The site's own emails (receipts,
   order alerts, shipped, admin invite/reset) go through `POST /api/v1/email/send`, which
   isn't wallet-billed, so they keep working either way. The account's monthly send limit
   is 0, which means no cap.
2. **API key (done 2026-11-11):** "House of Track site — shop email + purchases" in TEGO
   (Admin → API keys), scopes `email:send` + `purchases:write` (+ `contacts:write` since
   2026-11-13), bound to the House
   of Track client → Vercel `TEGO_API_KEY`. TEGO's create form starts with **every**
   scope selected: turn the others off, don't click the two you want.
3. **Stripe Connect (done 2026-12-05):** House of Track's connected account is set up,
   and `STRIPE_CONNECTED_ACCOUNT_ID` is on Vercel Production and Preview. The next
   production deploy takes live cards. `STRIPE_SECRET_KEY` is done (2026-11-11): a live
   standard key on TEGO's platform account named "House of Track", so it can be rolled
   without touching the other sites. Creating a key needs the account owner's Touch ID.
4. **Database (done 2026-11-10):** Supabase project `house-of-track`, migration
   `0000_shop` applied and recorded in `public.__drizzle_migrations`. A least-privilege
   app role **owns** the tables: RLS is on with no policies, so only the owner can read
   them (a non-owner role sees zero rows). Use the `aws-1-…` session/transaction
   pooler host; `aws-0` answers "tenant not found". Both pooler URLs are in Vercel
   production. Later migrations: `POSTGRES_URL_NON_POOLING=… npm run db:migrate`, run from
   `main` (a stale branch can miss a migration). The URLs are **Sensitive** in Vercel,
   so `vercel env pull` writes them blank and the script stops with "No Postgres URL": paste
   the session-pooler URL from Supabase instead. Applied so far: `0000`–`0005`
   (`0005_discount_codes` applied 2026-12-05). The `discount_codes` table is owned by
   `hot_app`, same as the other shop tables.
5. **Stripe webhook (done 2026-11-11):** destination `house-of-track` on TEGO's platform
   account (Your account, Snapshot payload). Endpoint
   `https://www.houseoftrack.media/api/shop/webhook` with events
   `checkout.session.completed` and `checkout.session.expired` → Vercel
   `STRIPE_WEBHOOK_SECRET`. The endpoint ignores sessions from TEGO's other sites
   (anything without `metadata.site = "house-of-track"`). Verification goes through
   `getStripe()`, so the endpoint needs `STRIPE_SECRET_KEY` as well as the signing
   secret, or every event gets a 400. Live mode has no "send test event": the first real
   delivery shows up under the destination's Event deliveries.
6. **Alerts:** TEGO emails the client's order-alert list (empty means the account
   owner). /admin → Settings is the shop's own alert loop. Put each person on only one of
   the two lists, or they get the same order twice. See After payment.
7. **Catalog:** set up the real drop, products, photos and stock in `/admin` (docs/ADMIN.md).
   Keep the drop `draft` until it's ready, then `live` with an open time for a countdown.
8. **Redeploy after adding env vars** (`vercel --prod`): a deploy made before a var
   exists doesn't get it. Then run one real low-value order end to end and refund it.

## Open questions

- **Sales tax.** None is collected. House of Track is in Oregon (no sales tax) and far
  below other states' thresholds, but confirm before volume grows; Stripe Tax is the
  switch.
- **Admin.** Built: `/admin`, see docs/ADMIN.md. Orders are marked shipped there, which
  emails the buyer their tracking.
