# Website updates, December 2026: build spec

Owner decisions were taken on 2 December 2026. This file is the engineering
contract for the build. Delivery fee at checkout is **out of scope**.

Four tracks. Tracks A, B and C are built in parallel from the same base commit
and merged into `work/olu/website-updates`. Track D is built on top of the
merged result.

| Track | What | Migration |
|---|---|---|
| A | Cart bubble, remove the "10% off first order" heading | none |
| B | Stock rule (shop + factory), sold-out blocking, Seasonal Blends | `0091_seasonal_products` (`when` 1788200000000) |
| C | Discount rules, discount on orders, upsell nudge | `0092_discount_rules` (`when` 1788300000000) |
| D | Pre-order requests | `0093_preorder_requests` (`when` 1788400000000) |

Migrations are hand-written SQL in `packages/db/migrations`, additive only,
idempotent (`IF NOT EXISTS`), with a header comment that says what it adds and
how to undo it (see `0089_branch_expenses.sql`). Each one needs an entry in
`migrations/meta/_journal.json` with the exact tag and `when` above (the
migrator skips entries whose `when` is not greater than the last applied one)
and the matching drizzle schema change in `packages/db/src/schema`.
Never `ALTER TYPE ... ADD VALUE` on an existing enum in these migrations.

## Rules that apply to every track

- The server decides stock, price and discount. The browser only displays.
- Plain-English UI copy, no jargon. Money is whole naira (`integer`).
- The till (`apps/admin` `/branch/sell`) is not changed in this build. It is
  being redesigned in an open PR and takes transfer only.
- New public pages follow `seo/AGENT.md` for titles, descriptions and indexing.
- Tests: unit tests next to the code (`*.test.ts`, vitest). API behaviour gets
  an integration test in `apps/api/test/integration`. This machine has no
  Docker; run integration suites against local Postgres with
  `ITEST_PG_URL="postgres://mac@localhost:5432/postgres" npx vitest run test/integration/<file>`
  from `apps/api`. One test in `online-order.test.ts` ("quote: a branch with an
  address but no coords") already fails on master and is not ours.
- Before finishing: `pnpm typecheck` and `pnpm lint` at the repo root, and the
  tests of every package touched.

## Track A: cart

- Adding a juice no longer opens the cart drawer. A short "Added" confirmation
  shows instead.
- A round floating cart bubble is shown on every screen size whenever the cart
  has items and the drawer is closed. It shows the item count and subtotal. The
  customer can drag it anywhere; it stays inside the screen, remembers its
  place for the session, and a tap (not a drag) opens the drawer. Keyboard
  users can focus and activate it.
- The newsletter heading "Get 10% Off Your First Order" is replaced. No
  discount was ever attached to it.
- A tap on "add" when every bottle left is already in the cart shows a short
  "Only N left, all in your cart" note beside the bubble instead of doing
  nothing.

## Track B: stock rule and Seasonal Blends

### Stock rule

A juice size is **sold out online only when the online shop and the factories
both have none**.

```
shop      = ledger balance at the online-default branch - live reservations   (availableVariantAtBranch, unchanged)
factory   = sum of ledger balance for the variant over active factories
committed = quantity on open unreserved online orders for the variant:
            sale_order.is_preorder = true AND produced_at IS NULL
            AND status IN ('confirmed','paid')
online_available = max(0, shop + factory - committed)
```

- `packages/domain` gains the factory and committed helpers and one
  `onlineAvailableVariant` function. The public catalogue returns
  `online_available` as each variant's `available`.
- Placing an online order (`apps/api/src/lib/online-order.ts`, used by the
  storefront checkout and staff chat orders):
  - every line fits in `shop`: unchanged path, reservations at the branch,
    `is_preorder = false`;
  - otherwise every line must fit in `online_available`. The order is saved
    with `is_preorder = true` (no reservation; stock is deducted at fulfilment,
    which is how the existing fulfil screen already works) and takes
    `pg_advisory_xact_lock` on a fixed key so two such orders cannot both claim
    the same factory bottles;
  - a line that fits in neither is refused: HTTP 409, code `out_of_stock`,
    details listing `{variant_id, name, size_ml, wanted, available}`. **The
    automatic paid pre-order for sold-out juices is removed.**
  - delivery timing treats every accepted line as in stock ("sell as normal").
- Admin: an order with `is_preorder = true` shows a clear note on its detail
  page and in the online-orders list: "Shop is short. Bring bottles from the
  factory before fulfilling." Existing pre-order queues keep working.
- Storefront: a sold-out size shows a disabled "Sold out" button and a
  "Request a pre-order" link to `/pre-order?juice=<slug>` (the page arrives in
  track D; the link is fine before then). Quantity in the cart cannot go above
  `available`. A cart that holds a now sold-out line shows it clearly and
  checkout is blocked until it is removed. The `out_of_stock` error is shown in
  plain words. All "pre-order"/"made to order" wording tied to the old
  automatic behaviour is removed from the storefront. The no-JavaScript
  checkout path follows the same rules.

### Seasonal Blends

- `product.is_seasonal boolean NOT NULL DEFAULT false`,
  `product.in_season boolean NOT NULL DEFAULT true`.
- The migration also sets `is_seasonal = true, in_season = false` for slugs
  `tropical-mango` and `guava-punch` (owner decision). Nothing else is touched;
  Nourish Blend waits for the new recipe.
- Catalogue returns both flags. An out-of-season juice has `available = 0` on
  every variant and cannot be ordered; the order code refuses it with HTTP 409,
  code `out_of_season`.
- Admin product screen: two switches, "Seasonal juice" and "In season now".
- Storefront `/juices`: a "Seasonal Blends" section. In-season seasonal juices
  are ordered as normal. Out-of-season ones are greyed, labelled "Out of
  season", "Back when the fruit is", and cannot be added. Their product pages
  stay live and indexable, with the same label. Seasonal juices do not also
  appear in the main grid.
- An out-of-season juice cannot be pre-ordered either (owner rule, 7 December
  2026; it could until then). The pre-order form does not list it, its product
  page has no pre-order link, `POST /v1/public/preorder-requests` refuses it
  with HTTP 409 `out_of_season`, and staff cannot accept a request for a juice
  that went out of season after it was sent (they decline it, or switch the
  juice back in season). The till is not covered: staff can still ring one up.

## Track C: discounts and upsell

### Data

`discount_rule`: `id`, `name` (shown to customers), `kind` text check in
(`percent`, `amount`, `free_bottle`), `min_bottles` int >= 1, `percent_off` int
1..100 null, `amount_off_ngn` int null, `free_bottles` int null,
`applies_online` bool, `applies_chat` bool, `applies_till` bool, `is_active`
bool, `starts_at`/`ends_at` timestamptz null, audit columns, `deleted_at`.

`sale_order`: `discount_ngn int NOT NULL DEFAULT 0`, `discount_rule_id uuid
NULL`, `discount_label text NULL`. `total_ngn = subtotal_ngn - discount_ngn +
delivery_fee_ngn`.

### Pricing (pure functions in `packages/shared`, used by API and storefront)

- Input: rules, cart lines `{unitPriceNgn, quantity}`, channel, now.
- A rule is eligible when active, inside its dates, switched on for the
  channel, and total bottles >= `min_bottles`.
- `percent`: floor(subtotal x percent / 100). `amount`: min(amount, subtotal).
  `free_bottle`: sum of the `free_bottles` cheapest unit prices in the cart.
- No rule takes more than 90% of the juice total, so an online order always has
  something to pay (the payment provider cannot take ₦0). The rule form refuses
  more than 90% off and "every bottle free".
- Exactly one rule applies: the eligible rule with the largest discount (ties:
  higher `min_bottles`, then older rule). No stacking.
- `nextTier`: the not-yet-eligible rule with the smallest `min_bottles` above
  the current bottle count, with `bottlesNeeded`. A rule that would save no
  more than the discount already on the cart is never offered.

### Behaviour

- `placeOnlineOrder` takes a `discountChannel` (`online` for the storefront,
  `chat` for staff chat orders), computes the discount in the transaction and
  stores the three columns. The amount sent to the payment provider is the
  discounted `total_ngn`.
- Everything that reads order money is checked: order pages, receipts, emails
  and alerts, reports and dashboards, refunds and returns. Revenue is net of
  discount. A refund can never exceed what was paid.
- `GET /v1/public/discounts` returns active online rules for display.
- Owner screen "Discounts" in `apps/admin`: list, create, edit, switch on/off,
  channel switches. "Shop till" is shown but disabled with the note "Arrives
  with the new till". Writes are audited and need an owner-level capability.
- Storefront: discount line in the cart drawer, checkout summary and order
  page.
- Upsell: when the cart drawer is open it shows a progress line ("Add 2 more
  bottles to get 5% off"). When the drawer is closed and the customer has just
  added a juice that leaves them exactly one bottle short, a pop-up offers
  "Add one more" (adds one more of the juice just added) or "No thanks". The
  pop-up shows at most once per rule per browser session and never while the
  drawer is open.

## Track D: pre-order requests

A pre-order is a **request**. Nothing is promised or paid until staff accept.
It is its own route, separate from checkout.

- A request is a `sale_order` row, so its order number never changes.
  New columns: `is_preorder_request bool NOT NULL DEFAULT false`,
  `preorder_request_status text NULL` check in (`requested`, `accepted`,
  `declined`), `preorder_decided_at`, `preorder_decided_by_user_id`,
  `preorder_decline_reason`, `preorder_notify_method text NULL` check in
  (`whatsapp`, `manual`), `preorder_pay_by timestamptz NULL`.
- While `requested`, the row has `status = 'draft'`, `payment_status =
  'pending'`, no reservation, no payment session. Every existing list, report,
  queue, reminder and expiry job must ignore `is_preorder_request` rows that are
  not `accepted`.
- `POST /v1/public/preorder-requests`: items (any active, in-season juice, any
  size, including sold-out; an out-of-season juice is refused, see Seasonal
  Blends), name, phone, optional email, address,
  state, wanted date, note. Same bot check and rate limit as checkout. Prices
  are taken from the current price list. Discount rules apply as for an online
  order and are recomputed at acceptance.
- Staff (`apps/admin`): a "Pre-order requests" list with Accept and Decline.
  - Accept: staff set the delivery date, choose how the customer is told
    (`whatsapp` or `manual`). The row becomes `status = 'confirmed'`,
    `is_preorder = true`, `preorder_request_status = 'accepted'`,
    `preorder_pay_by = now + 48h`. The unpaid-order expiry and reminder use
    `preorder_pay_by` for these rows instead of the standard window.
  - Decline: optional reason. Row becomes `status = 'cancelled'`,
    `preorder_request_status = 'declined'`.
  - After either, the screen shows the message to send, a copy button and a
    `wa.me` link that opens WhatsApp with the message filled in. With
    `whatsapp`, the message is also queued through the existing WhatsApp send
    path; if that fails, staff are told to send it by hand. The accept message
    carries the order number and the order page link.
- Customer: `/pre-order` form, then the existing order page
  `/order/<orderNumber>` showing "Waiting for our reply", "Accepted: pay now"
  (existing pay-again session endpoint) or "We could not do this one". Once
  paid it is the normal order page with tracking.
- Once paid, the order sits in the existing pre-order fulfilment queue.

### As built (differences from the plan above)

- Two more columns: `preorder_wanted_date` (the day the customer asked for)
  and `preorder_accept_note` (a note from staff shown to the customer).
- Line prices are fixed when the customer asks; only the discount is worked out
  again when staff accept. Delivery fee on a request is ₦0, as for scheduled
  website orders. Accepting is not blocked by stock.
- The wanted date must be from tomorrow to 92 days ahead (Lagos).
- Decline also takes a notify method (default `manual`). A declined request has
  `cancel_reason = 'preorder_declined'`.
- Staff choose the time of day when they accept (`delivery_window`: morning,
  afternoon or evening; no Sunday mornings). The customer sees it on the order
  page and in the message.
- **Pay-by.** 48 hours after staff accept, or 6pm (Lagos) the day before
  delivery when that is sooner, and never less than 3 hours (`preorderPayBy`).
- **Stock hold.** An accepted request counts as `committed` in the stock rule
  only from the day before its delivery date (Lagos). Before that it holds
  nothing back, so a pre-order for next week cannot make a juice read "sold
  out" while bottles are on the shelf. Factory-backed website orders are
  unchanged: they are committed from the moment they are placed.
- Readers use `liveSaleOrder()` / `liveSaleOrderSql(alias)` from `@ms/db` to
  skip requests that are not accepted.
- An accepted, unpaid request gets one reminder when under 12 hours are left.

## Going live

- Migrations `0091`, `0092`, `0093` deploy together, in that order.
- Tropical Mango and Nourish Blend were retired on the live site earlier
  (`scripts/retire-flavours.sql`) and `/juices/tropical-mango` redirects to
  `/juices`. `0091` flags Tropical Mango as seasonal, but a retired juice stays
  hidden. Only Guava Punch will show under Seasonal Blends until the owner
  decides whether Tropical Mango comes back.
