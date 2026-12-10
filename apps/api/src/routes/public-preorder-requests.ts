/**
 * POST /v1/public/preorder-requests: a customer asks for a pre-order (website
 * updates, December 2026, track D). Anonymous, like checkout: the same bot
 * check (Turnstile) and the same rate limit. Any active, in-season juice and
 * size may be asked for, sold out included; an out-of-season juice is refused
 * (409 out_of_season). Nothing is reserved or
 * charged; the customer is sent to the order page for the new code, which says
 * "Waiting for our reply" until staff decide.
 */
import { Hono } from "hono";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { customer, saleOrder, type DbClient } from "@ms/db";
import { onlineBranch } from "@ms/domain";
import { phonesMatch, PREORDER_MAX_DAYS_AHEAD } from "@ms/shared";
import { rateLimit } from "../middleware/rate-limit.js";
import { BusinessError } from "../lib/errors.js";
import { verifyTurnstileToken } from "../lib/turnstile.js";
import { env } from "../env.js";
import { lagosDateStr } from "../lib/online-order.js";
import { placePreorderRequest } from "../lib/preorder-request.js";

const blankToUndef = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const CreateRequest = z.object({
  items: z
    .array(z.object({ variant_id: z.string().uuid(), quantity: z.number().int().min(1).max(200) }))
    .min(1)
    .max(30),
  customer: z.object({
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().min(7).max(30),
    email: z.preprocess(blankToUndef, z.string().trim().email().max(200).optional()),
    address: z.string().trim().min(3).max(500),
    alt_phone: z.preprocess(blankToUndef, z.string().trim().max(30).optional()),
  }),
  // A blank state means "not given" (Lagos), as at checkout.
  delivery_state: z.preprocess(blankToUndef, z.string().trim().min(1).max(60).optional()),
  /** Lagos calendar date the customer would like it, YYYY-MM-DD. */
  wanted_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "wanted_date must be YYYY-MM-DD"),
  notes: z.preprocess(blankToUndef, z.string().trim().max(1000).optional()),
  turnstile_token: z.string().optional(),
});

/** Lagos calendar date `days` after the Lagos date of `ms`. */
function lagosDatePlus(ms: number, days: number): string {
  return lagosDateStr(ms + days * 86_400_000);
}

function body201(o: typeof saleOrder.$inferSelect) {
  return {
    data: {
      id: o.id,
      order_number: o.orderNumber,
      preorder_request_status: o.preorderRequestStatus,
      total_ngn: o.totalNgn,
    },
  };
}

export function publicPreorderRequestRoutes(db: DbClient) {
  const r = new Hono();
  // The same limit as checkout (public-orders).
  r.use("*", rateLimit({ points: 30, durationSeconds: 60, keyPrefix: "public-preorder-requests" }));

  r.post("/", async (c) => {
    const body = CreateRequest.parse(await c.req.json());
    const idempotencyKey = c.req.header("idempotency-key");
    if (!idempotencyKey || !z.string().uuid().safeParse(idempotencyKey).success) {
      throw new BusinessError("validation_failed", "idempotency-key header required", 400);
    }

    // A retry of a send that saved the request but did not finish: hand back
    // the same request, never a second one (as checkout does). Same phone only.
    const [prior] = await db
      .select()
      .from(saleOrder)
      .where(and(eq(saleOrder.idempotencyKey, idempotencyKey), eq(saleOrder.isPreorderRequest, true)));
    if (prior) {
      const [cust] = prior.customerId
        ? await db.select({ phone: customer.phone }).from(customer).where(eq(customer.id, prior.customerId))
        : [];
      if (!cust?.phone || !phonesMatch(cust.phone, body.customer.phone)) {
        throw new BusinessError("idempotency_key_reused", "idempotency key reused with different payload", 409);
      }
      return c.json(body201(prior), 201);
    }

    const human = await verifyTurnstileToken(
      env.TURNSTILE_SECRET,
      body.turnstile_token,
      c.req.header("cf-connecting-ip") ?? undefined,
    );
    if (!human) {
      throw new BusinessError("validation_failed", "Bot check failed. Please try again.", 400);
    }

    const now = Date.now();
    const earliest = lagosDatePlus(now, 1);
    const latest = lagosDatePlus(now, PREORDER_MAX_DAYS_AHEAD);
    if (Number.isNaN(Date.parse(`${body.wanted_date}T12:00:00Z`))) {
      throw new BusinessError("validation_failed", "Choose a real date.", 422);
    }
    if (body.wanted_date < earliest) {
      throw new BusinessError("validation_failed", "Choose a date from tomorrow onwards.", 422);
    }
    if (body.wanted_date > latest) {
      throw new BusinessError("validation_failed", "Choose a date within the next three months.", 422);
    }

    const branch = await onlineBranch(db);
    if (!branch) {
      throw new BusinessError("service_unavailable", "We can't take requests right now. Please message us on WhatsApp.", 503);
    }

    const { order } = await db.transaction((tx) =>
      placePreorderRequest(tx, {
        branchId: branch.id,
        idempotencyKey,
        customer: {
          name: body.customer.name,
          phone: body.customer.phone,
          email: body.customer.email ?? null,
          address: body.customer.address,
          altPhone: body.customer.alt_phone ?? null,
        },
        items: body.items,
        deliveryState: body.delivery_state ?? null,
        wantedDate: body.wanted_date,
        notes: body.notes ?? null,
      }),
    );
    return c.json(body201(order), 201);
  });

  return r;
}
