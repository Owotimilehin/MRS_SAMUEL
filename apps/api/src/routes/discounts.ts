/**
 * Discount rules (website updates Dec 2026, track C).
 *
 *   /v1/discounts         the owner's "Discounts" screen: list, create, edit,
 *                         switch on/off, delete (soft). Needs discounts.manage
 *                         (owner-only by default). Every write is audited.
 *   /v1/public/discounts  the rules the storefront may show: switched on, on
 *                         for the website, not deleted, not ended. Display only;
 *                         placeOnlineOrder decides the money.
 *
 * The till switch (applies_till) is stored but cannot be set here: walk-up
 * sales do not take discounts until the new till ships.
 */
import { Hono } from "hono";
import { and, asc, desc, eq, gt, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { discountRule, type DbClient } from "@ms/db";
import { DISCOUNT_KINDS, discountRuleProblems } from "@ms/shared";
import { requireAuth, requireCapability } from "../middleware/auth.js";
import { writeAudit } from "../middleware/audit.js";
import { BusinessError } from "../lib/errors.js";
import { rateLimit } from "../middleware/rate-limit.js";

const isoDate = z.string().datetime({ offset: true });

const CreateRule = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(DISCOUNT_KINDS),
  min_bottles: z.number().int().min(1).max(1000),
  percent_off: z.number().int().min(1).max(100).nullable().optional(),
  amount_off_ngn: z.number().int().min(1).max(10_000_000).nullable().optional(),
  free_bottles: z.number().int().min(1).max(1000).nullable().optional(),
  applies_online: z.boolean().optional().default(true),
  applies_chat: z.boolean().optional().default(true),
  is_active: z.boolean().optional().default(true),
  starts_at: isoDate.nullable().optional(),
  ends_at: isoDate.nullable().optional(),
});
const PatchRule = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  kind: z.enum(DISCOUNT_KINDS).optional(),
  min_bottles: z.number().int().min(1).max(1000).optional(),
  percent_off: z.number().int().min(1).max(100).nullable().optional(),
  amount_off_ngn: z.number().int().min(1).max(10_000_000).nullable().optional(),
  free_bottles: z.number().int().min(1).max(1000).nullable().optional(),
  applies_online: z.boolean().optional(),
  applies_chat: z.boolean().optional(),
  is_active: z.boolean().optional(),
  starts_at: isoDate.nullable().optional(),
  ends_at: isoDate.nullable().optional(),
});

type RuleRow = typeof discountRule.$inferSelect;
type RuleFields = Pick<
  RuleRow,
  "name" | "kind" | "minBottles" | "percentOff" | "amountOffNgn" | "freeBottles" | "appliesOnline" | "appliesChat" | "isActive" | "startsAt" | "endsAt"
>;

/** Keep only the amount field that belongs to the kind, then refuse a rule that makes no sense. */
function normalise(f: RuleFields): RuleFields {
  const out: RuleFields = {
    ...f,
    percentOff: f.kind === "percent" ? f.percentOff : null,
    amountOffNgn: f.kind === "amount" ? f.amountOffNgn : null,
    freeBottles: f.kind === "free_bottle" ? f.freeBottles : null,
  };
  const problems = discountRuleProblems(out);
  if (problems.length > 0) {
    throw new BusinessError("validation_failed", problems[0]!, 422, { problems });
  }
  return out;
}

const toDate = (v: string | null | undefined): Date | null => (v ? new Date(v) : null);

export function discountRoutes(db: DbClient) {
  const r = new Hono();
  r.use("*", requireAuth(), requireCapability("discounts.manage"));

  r.get("/", async (c) => {
    const rows = await db
      .select()
      .from(discountRule)
      .where(isNull(discountRule.deletedAt))
      .orderBy(desc(discountRule.isActive), asc(discountRule.minBottles), asc(discountRule.createdAt));
    return c.json({ data: rows });
  });

  r.post("/", async (c) => {
    const body = CreateRule.parse(await c.req.json());
    const auth = c.get("auth");
    const fields = normalise({
      name: body.name,
      kind: body.kind,
      minBottles: body.min_bottles,
      percentOff: body.percent_off ?? null,
      amountOffNgn: body.amount_off_ngn ?? null,
      freeBottles: body.free_bottles ?? null,
      appliesOnline: body.applies_online,
      appliesChat: body.applies_chat,
      isActive: body.is_active,
      startsAt: toDate(body.starts_at),
      endsAt: toDate(body.ends_at),
    });
    const [row] = await db
      .insert(discountRule)
      .values({ ...fields, appliesTill: false, createdByUserId: auth.userId, updatedByUserId: auth.userId })
      .returning();
    if (!row) throw new BusinessError("internal_error", "insert failed", 500);
    await writeAudit(db, c, { action: "discount_rule.create", entityType: "discount_rule", entityId: row.id, after: row });
    return c.json({ data: row }, 201);
  });

  r.patch("/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.string().uuid().safeParse(id).success) throw new BusinessError("not_found", "discount not found", 404);
    const body = PatchRule.parse(await c.req.json());
    const auth = c.get("auth");
    const [before] = await db
      .select()
      .from(discountRule)
      .where(and(eq(discountRule.id, id), isNull(discountRule.deletedAt)));
    if (!before) throw new BusinessError("not_found", "discount not found", 404);

    const fields = normalise({
      name: body.name ?? before.name,
      kind: body.kind ?? before.kind,
      minBottles: body.min_bottles ?? before.minBottles,
      percentOff: body.percent_off !== undefined ? body.percent_off : before.percentOff,
      amountOffNgn: body.amount_off_ngn !== undefined ? body.amount_off_ngn : before.amountOffNgn,
      freeBottles: body.free_bottles !== undefined ? body.free_bottles : before.freeBottles,
      appliesOnline: body.applies_online ?? before.appliesOnline,
      appliesChat: body.applies_chat ?? before.appliesChat,
      isActive: body.is_active ?? before.isActive,
      startsAt: body.starts_at !== undefined ? toDate(body.starts_at) : before.startsAt,
      endsAt: body.ends_at !== undefined ? toDate(body.ends_at) : before.endsAt,
    });
    const [row] = await db
      .update(discountRule)
      .set({ ...fields, updatedByUserId: auth.userId, updatedAt: new Date() })
      .where(eq(discountRule.id, id))
      .returning();
    if (!row) throw new BusinessError("internal_error", "update failed", 500);
    await writeAudit(db, c, { action: "discount_rule.update", entityType: "discount_rule", entityId: id, before, after: row });
    return c.json({ data: row });
  });

  // Soft delete: orders keep pointing at the rule they used.
  r.delete("/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.string().uuid().safeParse(id).success) throw new BusinessError("not_found", "discount not found", 404);
    const auth = c.get("auth");
    const [row] = await db
      .update(discountRule)
      .set({ deletedAt: new Date(), isActive: false, updatedByUserId: auth.userId, updatedAt: new Date() })
      .where(and(eq(discountRule.id, id), isNull(discountRule.deletedAt)))
      .returning();
    if (!row) throw new BusinessError("not_found", "discount not found", 404);
    await writeAudit(db, c, { action: "discount_rule.delete", entityType: "discount_rule", entityId: id, before: row });
    return c.json({ data: { ok: true } });
  });

  return r;
}

/** Shape of one rule on the public endpoint (snake_case, display fields only). */
export interface PublicDiscountRule {
  id: string;
  name: string;
  kind: RuleRow["kind"];
  min_bottles: number;
  percent_off: number | null;
  amount_off_ngn: number | null;
  free_bottles: number | null;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
}

export function publicDiscountRoutes(db: DbClient) {
  const r = new Hono();
  r.use("*", rateLimit({ points: 120, durationSeconds: 60, keyPrefix: "public-discounts" }));

  r.get("/", async (c) => {
    const now = new Date();
    const rows = await db
      .select()
      .from(discountRule)
      .where(
        and(
          eq(discountRule.isActive, true),
          eq(discountRule.appliesOnline, true),
          isNull(discountRule.deletedAt),
          or(isNull(discountRule.endsAt), gt(discountRule.endsAt, now)),
        ),
      )
      .orderBy(asc(discountRule.minBottles), asc(discountRule.createdAt));
    const data: PublicDiscountRule[] = rows.map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      min_bottles: row.minBottles,
      percent_off: row.percentOff,
      amount_off_ngn: row.amountOffNgn,
      free_bottles: row.freeBottles,
      starts_at: row.startsAt ? row.startsAt.toISOString() : null,
      ends_at: row.endsAt ? row.endsAt.toISOString() : null,
      created_at: row.createdAt.toISOString(),
    }));
    return c.json({ data });
  });

  return r;
}
