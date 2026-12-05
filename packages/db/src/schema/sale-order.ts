import { pgTable, uuid, text, integer, boolean, timestamp, pgEnum, index } from "drizzle-orm/pg-core";
import { branch } from "./branch.js";
import { customer } from "./customer.js";
import { product } from "./product.js";
import { productVariant } from "./product-variant.js";
import { productPrice } from "./product-price.js";
import { adminUser } from "./admin-user.js";
import { discountRule } from "./discount-rule.js";

export const saleChannel = pgEnum("sale_channel", [
  "walkup",
  "online",
  "phone",
  "whatsapp",
  "chowdeck_pickup",
]);

export const saleStatus = pgEnum("sale_status", [
  "draft",
  "confirmed",
  "paid",
  "handed_over",
  "out_for_delivery",
  "delivered",
  "failed",
  "cancelled",
  "reconcile_needed",
]);

export const paymentMethod = pgEnum("payment_method", [
  "cash",
  "card",
  "transfer",
  "chowdeck_external",
  "replacement",
]);

export const paymentStatus = pgEnum("payment_status", [
  "pending",
  "paid",
  "failed",
  "refunded",
]);

/**
 * SaleOrder is the single record for any sale across all channels. The
 * idempotency_key is generated client-side BEFORE the order is even submitted,
 * so the same retry from an offline branch tablet maps to the same server row.
 */
export const saleOrder = pgTable("sale_order", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderNumber: text("order_number").notNull().unique(),
  branchId: uuid("branch_id").notNull().references(() => branch.id),
  channel: saleChannel("channel").notNull(),
  customerId: uuid("customer_id").references(() => customer.id),
  status: saleStatus("status").notNull().default("draft"),
  subtotalNgn: integer("subtotal_ngn").notNull(),
  deliveryFeeNgn: integer("delivery_fee_ngn").notNull().default(0),
  totalNgn: integer("total_ngn").notNull(),
  paymentMethod: paymentMethod("payment_method").notNull(),
  paymentStatus: paymentStatus("payment_status").notNull().default("pending"),
  createdAtLocal: timestamp("created_at_local", { withTimezone: true }).notNull(),
  createdByUserId: uuid("created_by_user_id").references(() => adminUser.id),
  idempotencyKey: uuid("idempotency_key").notNull().unique(),
  externalReference: text("external_reference"),
  notes: text("notes"),
  cancelReason: text("cancel_reason"),
  cancelledByUserId: uuid("cancelled_by_user_id").references(() => adminUser.id),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  outForDeliveryAt: timestamp("out_for_delivery_at", { withTimezone: true }),
  // When set, the customer asked for a future delivery time.
  scheduledDeliveryAt: timestamp("scheduled_delivery_at", { withTimezone: true }),
  // Destination state. NULL or "Lagos" = in-area (courier dispatch). Any other
  // value = outside Lagos: automated dispatch is bypassed and delivery is ₦0.
  deliveryState: text("delivery_state"),
  deliveryProviderRef: text("delivery_provider_ref"),
  // The courier option the customer chose at checkout, encoded
  // `requestToken::courierId::serviceCode`. Passed to dispatch so we send the
  // exact courier they paid for (not the auto-cheapest).
  deliveryQuoteRef: text("delivery_quote_ref"),
  // The courier-validated dropoff captured at quote time. The address_code is
  // reused at dispatch so the rider routes to exactly the quoted+confirmed
  // address; the formatted string is what we show/store as the delivery address.
  deliveryAddressCode: text("delivery_address_code"),
  deliveryAddressFormatted: text("delivery_address_formatted"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  isPreorder: boolean("is_preorder").notNull().default(false),
  fulfilledAt: timestamp("fulfilled_at", { withTimezone: true }),
  fulfilledByUserId: uuid("fulfilled_by_user_id").references(() => adminUser.id),
  // Set when a preorder is produced (made / stock deducted) — distinct from
  // fulfilledAt, which means the order is complete (delivered/collected). A
  // delivery preorder is "produced" but not yet "fulfilled".
  producedAt: timestamp("produced_at", { withTimezone: true }),
  producedByUserId: uuid("produced_by_user_id").references(() => adminUser.id),
  // Set when payment reconciliation finds the business owes the customer
  // money back (e.g. a confirmed Payaza charge with no matching paid order,
  // or a duplicate charge). Null = no refund owed.
  refundOwedNgn: integer("refund_owed_ngn"),
  feeShortfallNgn: integer("fee_shortfall_ngn"),
  // Which payment provider created this order's checkout. Stamped at order
  // creation so the webhook / worker sweep / on-view re-verify confirm it
  // against the RIGHT provider even if the owner flips the active-provider
  // toggle mid-flight. Null on rows created before this column existed → the
  // reconcile paths default those to "payaza".
  paymentProvider: text("payment_provider"),
  // Secondary contact for delivery when the primary phone isn't reachable on WhatsApp.
  altPhone: text("alt_phone"),
  // Discount (migration 0092): total_ngn = subtotal_ngn - discount_ngn + delivery_fee_ngn.
  // Set by placeOnlineOrder from the one rule that applied; walk-up sales are always 0.
  discountNgn: integer("discount_ngn").notNull().default(0),
  discountRuleId: uuid("discount_rule_id").references(() => discountRule.id),
  // The rule's name as the customer saw it when ordering.
  discountLabel: text("discount_label"),
}, (t) => ({
  // Reports/dashboards filter status IN (...) over a created_at_local range; the
  // status column leads so the range scan on created_at_local stays sargable.
  idxStatusCreated: index("idx_sale_order_status_created").on(t.status, t.createdAtLocal),
  // /reports/overview splits today's counts by channel.
  idxChannelCreated: index("idx_sale_order_channel_created").on(t.channel, t.createdAtLocal),
  // POS sync pull: rows for a branch touched since the cursor.
  idxBranchUpdated: index("idx_sale_order_branch_updated").on(t.branchId, t.updatedAt),
  // Preorder/overview counts: is_preorder = true AND status IN (...).
  idxPreorderStatus: index("idx_sale_order_preorder_status").on(t.isPreorder, t.status),
  // Production worklist: open preorders awaiting production.
  idxPreorderProduced: index("idx_sale_order_preorder_produced").on(t.isPreorder, t.producedAt),
  // Customer order history / FK lookups.
  idxCustomer: index("idx_sale_order_customer").on(t.customerId),
}));

export const saleOrderItem = pgTable("sale_order_item", {
  id: uuid("id").primaryKey().defaultRandom(),
  saleOrderId: uuid("sale_order_id")
    .notNull()
    .references(() => saleOrder.id, { onDelete: "cascade" }),
  productId: uuid("product_id").notNull().references(() => product.id),
  variantId: uuid("variant_id").references(() => productVariant.id),
  productPriceId: uuid("product_price_id").notNull().references(() => productPrice.id),
  quantity: integer("quantity").notNull(),
  unitPriceNgn: integer("unit_price_ngn").notNull(),
  lineTotalNgn: integer("line_total_ngn").notNull(),
  notes: text("notes"),
}, (t) => ({
  // The critical FK index: every report joins items → orders on this column and
  // the POS sync loads items by inArray(sale_order_id). Was previously unindexed
  // → sequential scan on every join.
  idxOrder: index("idx_sale_order_item_order").on(t.saleOrderId),
}));
