import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { createDbClient } from "@ms/db";
import type { DbClient } from "@ms/db";
import { requestIdMiddleware } from "./middleware/request-id.js";
import { onError } from "./middleware/error.js";
import { idempotencyMiddleware } from "./middleware/idempotency.js";
import { authRoutes } from "./auth/routes.js";
import { healthRoutes } from "./routes/health.js";
import { productRoutes } from "./routes/products.js";
import { mediaRoutes } from "./routes/media.js";
import { branchRoutes } from "./routes/branches.js";
import { productionRunRoutes } from "./routes/production-runs.js";
import { stockRoutes } from "./routes/stock.js";
import { inventoryRoutes } from "./routes/inventory.js";
import { expenseRoutes } from "./routes/expenses.js";
import { branchExpenseRoutes } from "./routes/branch-expenses.js";
import { packagingRoutes } from "./routes/packaging.js";
import { vendorRoutes } from "./routes/vendors.js";
import { transferRoutes } from "./routes/transfers.js";
import { reviewRoutes } from "./routes/review.js";
import { factoryRoutes } from "./routes/factories.js";
import { saleRoutes } from "./routes/sales.js";
import { preorderRoutes } from "./routes/preorders.js";
import { preorderRequestRoutes } from "./routes/preorder-requests.js";
import { publicPreorderRequestRoutes } from "./routes/public-preorder-requests.js";
import { branchPreorderRoutes } from "./routes/branch-preorders.js";
import { customerRoutes } from "./routes/customers.js";
import { syncRoutes } from "./routes/sync.js";
import { publicCatalogRoutes } from "./routes/public-catalog.js";
import { publicOrderRoutes } from "./routes/public-orders.js";
import { publicCartRoutes } from "./routes/public-cart.js";
import { publicInstagramRoutes } from "./routes/public-instagram.js";
import { opayWebhookRoutes } from "./routes/webhooks-opay.js";
import { returnRoutes } from "./routes/returns.js";
import { dailyCloseRoutes } from "./routes/daily-close.js";
import { shiftOpenRoutes } from "./routes/shift-open.js";
import { reportRoutes } from "./routes/reports.js";
import { telemetryRoutes } from "./routes/telemetry.js";
import { adminUserRoutes } from "./routes/admin-users.js";
import { auditLogRoutes } from "./routes/audit-log.js";
import { blogRoutes } from "./routes/blog.js";
import { marketingRoutes } from "./routes/marketing.js";
import { discountRoutes, publicDiscountRoutes } from "./routes/discounts.js";
import { publicBlogRoutes } from "./routes/public-blog.js";
import { publicContactRoutes } from "./routes/public-contact.js";
import { publicEnquiryRoutes } from "./routes/public-enquiries.js";
import { shipbubbleWebhookRoutes } from "./routes/webhooks-shipbubble.js";
import { deliveryReconcileRoutes } from "./routes/delivery-reconcile.js";
import { deliveryAdminRoutes } from "./routes/delivery-admin.js";
import { paymentsAdminRoutes } from "./routes/payments-admin.js";
import { onlineOrdersQueueRoutes } from "./routes/online-orders-queue.js";
import { settingsRoutes, publicSettingsRoutes } from "./routes/settings.js";
import { inboxRoutes } from "./routes/inbox.js";
import { socialCommentRoutes } from "./routes/social-comments.js";
import { inboxSettingsRoutes } from "./routes/inbox-settings.js";
import { inboxReportRoutes } from "./routes/inbox-reports.js";
import { inboxCallRoutes } from "./routes/inbox-calls.js";
import { inboxTaskRoutes } from "./routes/inbox-tasks.js";
import { channelRoutes } from "./routes/channels.js";
import { metaHealthRoutes } from "./routes/meta-health.js";
import { channelChatSetupRoutes } from "./routes/channel-chat-setup.js";
import { channelPageRoutes } from "./routes/channel-page-details.js";
import { whatsappProfileRoutes } from "./routes/whatsapp-profile.js";
import { templateRoutes } from "./routes/templates.js";
import { waFlowRoutes } from "./routes/wa-flows.js";
import { whatsappFlowsEndpointRoutes } from "./routes/webhooks-whatsapp-flows.js";
import { catalogueRoutes } from "./routes/catalogue.js";
import { adRoutes } from "./routes/ads.js";
import { chatOrderRoutes } from "./routes/inbox-chat-orders.js";
import { socialPostRoutes } from "./routes/social-posts.js";
import { insightRoutes } from "./routes/insights.js";
import { leadRoutes } from "./routes/leads.js";
import { contactRoutes } from "./routes/contacts.js";
import { broadcastRoutes } from "./routes/broadcasts.js";
import { whatsappWebhookRoutes } from "./routes/webhooks-whatsapp.js";
import { metaWebhookRoutes } from "./routes/webhooks-meta.js";
import { firefliesWebhookRoutes } from "./routes/webhooks-fireflies.js";
import { voiceWebhookRoutes, voiceAppRoutes } from "./routes/voice.js";

let cachedDb: DbClient | null = null;
function getDb(): DbClient {
  if (cachedDb) return cachedDb;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL required");
  cachedDb = createDbClient(url);
  return cachedDb;
}

export function buildApp(): Hono {
  const db = getDb();
  const app = new Hono();
  app.use("*", requestIdMiddleware());
  app.use(
    "*",
    secureHeaders({
      strictTransportSecurity: "max-age=15552000; includeSubDomains",
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
      xFrameOptions: "DENY",
      xContentTypeOptions: "nosniff",
      referrerPolicy: "strict-origin-when-cross-origin",
    }),
  );
  app.onError(onError);

  app.get("/", (c) => c.json({ service: "ms-api", ok: true }));

  // Idempotency applies to all /v1/* mutations.
  app.use("/v1/*", idempotencyMiddleware(db));

  app.route("/v1/auth", authRoutes(db));
  app.route("/v1/health", healthRoutes(db));
  app.route("/v1/products", productRoutes(db));
  app.route("/v1/media", mediaRoutes(db));
  app.route("/v1/branches", branchRoutes(db));
  app.route("/v1/production-runs", productionRunRoutes(db));
  app.route("/v1/stock", stockRoutes(db));
  app.route("/v1/inventory", inventoryRoutes(db));
  app.route("/v1/transfers", transferRoutes(db));
  app.route("/v1/review", reviewRoutes(db));
  app.route("/v1/factories", factoryRoutes(db));
  // Nested branch routes: /v1/branches/:branchId/sales/...
  // Delivery sub-router must be mounted before the sales router so Hono's
  // longer/more-specific path wins when matching /:saleId/delivery/*.
  app.route("/v1/branches/:branchId/sales/:saleId/delivery", deliveryAdminRoutes(db));
  app.route("/v1/branches/:branchId/sales", saleRoutes(db));
  app.route("/v1/preorders", preorderRoutes(db));
  // Pre-order requests (website updates Dec 2026, track D): the staff side.
  app.route("/v1/preorder-requests", preorderRequestRoutes(db));
  app.route("/v1/branches/:branchId/preorders", branchPreorderRoutes(db));
  app.route("/v1/branches/:branchId/returns", returnRoutes(db));
  app.route("/v1/branches/:branchId/daily-close", dailyCloseRoutes(db));
  app.route("/v1/branches/:branchId/shift-open", shiftOpenRoutes(db));
  app.route("/v1/branches/:branchId/expenses", branchExpenseRoutes(db));
  app.route("/v1/reports", reportRoutes(db));
  app.route("/v1/expenses", expenseRoutes(db));
  app.route("/v1/packaging", packagingRoutes(db));
  app.route("/v1/vendors", vendorRoutes(db));
  app.route("/v1/telemetry", telemetryRoutes(db));
  app.route("/v1/sync", syncRoutes(db));
  app.route("/v1/admin/users", adminUserRoutes(db));
  app.route("/v1/audit-log", auditLogRoutes(db));
  app.route("/v1/customers", customerRoutes(db));
  app.route("/v1/blog", blogRoutes(db));
  app.route("/v1/marketing", marketingRoutes(db));
  app.route("/v1/discounts", discountRoutes(db));
  app.route("/v1/online-orders", paymentsAdminRoutes(db));
  app.route("/v1/online-orders", onlineOrdersQueueRoutes(db));
  app.route("/v1/settings", settingsRoutes(db));
  // Unified inbox (WhatsApp + calls) — staff side.
  app.route("/v1/inbox/settings", inboxSettingsRoutes(db));
  app.route("/v1/inbox/reports", inboxReportRoutes(db));
  // Calls as their own section of the suite (call log, call-backs, metrics).
  app.route("/v1/inbox/calls", inboxCallRoutes(db));
  // Snooze, reminders and the reply-time target (suite spec 15).
  app.route("/v1/inbox/tasks", inboxTaskRoutes(db));
  app.route("/v1/inbox/voice", voiceAppRoutes(db));
  // Carts sent from WhatsApp (suite spec 08). Mounted above /v1/inbox so its longer path wins.
  app.route("/v1/inbox/chat-orders", chatOrderRoutes(db));
  app.route("/v1/inbox", inboxRoutes(db));
  // Comments on Facebook and Instagram posts (suite spec 03).
  app.route("/v1/social/comments", socialCommentRoutes(db));
  // Business suite: channel accounts (Facebook Page, Instagram).
  // Chat set-up is mounted first so its longer path wins over /v1/channels/:id.
  app.route("/v1/channels/:accountId/chat-setup", channelChatSetupRoutes(db));
  app.route("/v1/channels/:accountId/page", channelPageRoutes(db));
  app.route("/v1/channels", channelRoutes(db));
  // Watchdog (blueprint stage 1): what the hourly Meta connection check last found.
  app.route("/v1/meta-health", metaHealthRoutes(db));
  app.route("/v1/whatsapp-profile", whatsappProfileRoutes(db));
  // WhatsApp template authoring (suite spec 06).
  app.route("/v1/templates", templateRoutes(db));
  // WhatsApp forms (Flows): manage the built-in forms (suite spec 07).
  app.route("/v1/wa-flows", waFlowRoutes(db));
  // Business suite: catalogue sync and selling in chat (suite spec 08).
  app.route("/v1/catalogue", catalogueRoutes(db));
  // Business suite: posts to Facebook and Instagram (suite spec 09).
  app.route("/v1/social", socialPostRoutes(db));
  // Business suite: statistics from Facebook, Instagram and WhatsApp (suite spec 11).
  app.route("/v1/insights", insightRoutes(db));
  // Business suite: leads from Meta lead forms (suite spec 13).
  app.route("/v1/leads", leadRoutes(db));
  // Business suite: ad results, spend and click-to-chat adverts (suite spec 12).
  app.route("/v1/ads", adRoutes(db));
  // Contacts (suite spec 14, Phase A).
  app.route("/v1/contacts", contactRoutes(db));
  app.route("/v1/broadcasts", broadcastRoutes(db));

  // Public (unauthenticated) routes — customer site + webhooks
  app.route("/v1/public/catalog", publicCatalogRoutes(db));
  app.route("/v1/public/cart", publicCartRoutes(db));
  app.route("/v1/public/orders", publicOrderRoutes(db));
  app.route("/v1/public/preorder-requests", publicPreorderRequestRoutes(db));
  app.route("/v1/public/instagram", publicInstagramRoutes());
  app.route("/v1/public/blog", publicBlogRoutes(db));
  app.route("/v1/public/contact", publicContactRoutes(db));
  app.route("/v1/public/enquiries", publicEnquiryRoutes(db));
  app.route("/v1/public/settings", publicSettingsRoutes(db));
  app.route("/v1/public/discounts", publicDiscountRoutes(db));
  app.route("/v1/public/telemetry", telemetryRoutes(db));
  app.route("/v1/webhooks/opay", opayWebhookRoutes(db));
  app.route("/v1/webhooks/shipbubble", shipbubbleWebhookRoutes(db));
  app.route("/v1/webhooks/whatsapp", whatsappWebhookRoutes(db));
  // WhatsApp forms, Phase B: the encrypted data endpoint. Answers 503 unless the private key is set (suite spec 07).
  app.route("/v1/webhooks/whatsapp-flows", whatsappFlowsEndpointRoutes(db));
  app.route("/v1/webhooks/meta", metaWebhookRoutes(db));
  // Fireflies.ai: "transcript ready" wake-ups for call recordings.
  app.route("/v1/webhooks/fireflies", firefliesWebhookRoutes(db));
  app.route("/v1/voice", voiceWebhookRoutes(db));
  app.route("/v1/webhooks/delivery-reconcile", deliveryReconcileRoutes(db));

  // Temporary echo endpoint used by idempotency integration tests.
  // TODO: remove once a real mutation endpoint exists (Phase 1).
  app.post("/v1/echo", async (c) => c.json({ data: await c.req.json() }));

  return app;
}

export const app = buildApp();
