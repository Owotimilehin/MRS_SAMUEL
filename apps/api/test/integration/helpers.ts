import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { createDbClient, adminUser, assertNonProdDb, branch, product, productVariant, productPrice, stockLedger, saleOrder, factory } from "@ms/db";
import { hashPassword } from "../../src/auth/argon.js";
import type { AdminRole, Capability } from "@ms/shared";
import type { Hono } from "hono";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, "../../../../packages/db/migrations");

/**
 * Where the test database comes from. Normally a throwaway Postgres container
 * (needs Docker). On a machine without Docker, set ITEST_PG_URL to a local
 * Postgres server's admin URL (e.g. postgres://me@localhost:5432/postgres) and
 * each suite gets its own freshly created database on that server instead,
 * dropped again on container.stop(). CI never sets it, so CI is unchanged.
 */
async function startTestPostgres(): Promise<{ container: StartedPostgreSqlContainer; url: string }> {
  const adminUrl = process.env.ITEST_PG_URL;
  if (!adminUrl) {
    const container = await new PostgreSqlContainer("postgres:16-alpine").start();
    return { container, url: container.getConnectionUri() };
  }
  assertNonProdDb(adminUrl);
  const name = `itest_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  await admin.end();
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  const url = u.toString();
  const local = {
    getConnectionUri: () => url,
    stop: async () => {
      const a = postgres(adminUrl, { max: 1, onnotice: () => {} });
      try {
        await a.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await a.end();
      }
    },
  };
  return { container: local as unknown as StartedPostgreSqlContainer, url };
}

export async function setupTestDb(): Promise<{
  container: StartedPostgreSqlContainer;
  url: string;
  db: ReturnType<typeof createDbClient>;
}> {
  const { container, url } = await startTestPostgres();
  assertNonProdDb(url);
  const sql = postgres(url, { max: 1 });
  await migrate(drizzle(sql), { migrationsFolder });
  await sql.end();
  process.env.DATABASE_URL = url;
  process.env.JWT_SIGNING_KEY ??= "test-only-jwt-signing-key-padding-XXXXXX";
  process.env.PUBLIC_API_URL ??= "http://localhost";
  process.env.PUBLIC_ADMIN_URL ??= "http://localhost";
  process.env.REDIS_URL ??= "redis://localhost:6379";
  process.env.RATE_LIMIT_DISABLED = "1";
  // OPay is the only provider, and placing an online order calls OPay's
  // cashier/create — without keys it throws and the order POST 500s. Give every
  // suite test keys plus fake OPay endpoints so nothing reaches the live API.
  // Confirmation needs a cashier/status "SUCCESS", which tests that assert a
  // flip-to-paid stub themselves, layered over this default.
  process.env.OPAY_MERCHANT_ID ??= "256625123456789";
  process.env.OPAY_PUBLIC_KEY ??= "OPAYPUB_TEST_itest";
  process.env.OPAY_SECRET_KEY ??= "OPAYPRV_TEST_itest";
  installOpayCashierStub();
  return { container, url, db: createDbClient(url) };
}

const OPAY_STUBBED = Symbol.for("ms.itest.opayCashierStub");

/** Intercept OPay's two endpoints so no suite ever reaches the live provider:
 *  cashier/create returns a fake cashier URL, cashier/status answers PENDING
 *  (orders stay unpaid unless a test stubs a SUCCESS itself). Everything else
 *  hits the real fetch. Installed once per process — setupTestDb runs in every
 *  suite. */
function installOpayCashierStub(): void {
  const g = globalThis as typeof globalThis & { [OPAY_STUBBED]?: true };
  if (g[OPAY_STUBBED]) return;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/cashier/create")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            code: "00000",
            data: { cashierUrl: "https://sandboxcashier.opaycheckout.com/itest", orderNo: "itest" },
          }),
          { status: 200 },
        ),
      );
    }
    if (url.includes("/cashier/status")) {
      return Promise.resolve(
        new Response(JSON.stringify({ code: "00000", data: { status: "PENDING" } }), { status: 200 }),
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;
  g[OPAY_STUBBED] = true;
}

export async function seedOwner(db: ReturnType<typeof createDbClient>): Promise<{ id: string }> {
  const hash = await hashPassword("ownerpassword123");
  const [row] = await db
    .insert(adminUser)
    .values({
      email: "owner@example.com",
      passwordHash: hash,
      role: "owner",
    })
    .returning();
  if (!row) throw new Error("failed to seed owner");
  return row;
}

export async function loginAs(
  baseUrl: string,
  email: string,
  password: string,
): Promise<string> {
  const res = await fetch(`${baseUrl}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`login failed: ${res.status}`);
  return res.headers.get("set-cookie") ?? "";
}

/**
 * Sum the per-variant balance rows returned by `/v1/stock/...` and
 * `/v1/reports/branch-stock` for a given product, across all variant
 * buckets (incl. the NULL/legacy bucket). Tests that only ever produce
 * variant-less stock for a product can treat this as that product's total.
 */
export function stockBalance(
  rows: Array<{ product_id: string; variant_id?: string | null; balance: number }>,
  productId: string,
): number {
  return rows
    .filter((r) => r.product_id === productId)
    .reduce((sum, r) => sum + r.balance, 0);
}

/**
 * Spin up a Hono app and return it alongside its db handle.
 * The caller is responsible for calling server.close() + container.stop().
 * Uses the already-running DATABASE_URL set by setupTestDb().
 */
export async function makeTestApp(): Promise<{
  app: Hono;
  db: ReturnType<typeof createDbClient>;
  container: StartedPostgreSqlContainer;
}> {
  const tdb = await setupTestDb();
  await seedOwner(tdb.db);
  const { buildApp } = await import("../../src/test-app.js");
  return { app: buildApp(), db: tdb.db, container: tdb.container };
}

/**
 * Seed one active flavour (product) with a single 330ml variant priced at
 * ₦2500. Returns ids needed to drive stock/availability helpers.
 */
export async function seedCatalog(
  db: ReturnType<typeof createDbClient>,
): Promise<{ productId: string; variantId: string; branchId: string }> {
  const [prod] = await db
    .insert(product)
    .values({ name: "Test Juice", slug: `test-juice-${Date.now()}`, category: "regular" })
    .returning();
  if (!prod) throw new Error("seedCatalog: product insert failed");

  const [variant] = await db
    .insert(productVariant)
    .values({ productId: prod.id, sizeMl: 330, sku: `TJ330-${Date.now()}` })
    .returning();
  if (!variant) throw new Error("seedCatalog: variant insert failed");

  await db.insert(productPrice).values({ productId: prod.id, variantId: variant.id, priceNgn: 2500 });

  const [br] = await db
    .insert(branch)
    .values({ name: "Test Branch", code: `TB-${Date.now()}` })
    .returning();
  if (!br) throw new Error("seedCatalog: branch insert failed");

  return { productId: prod.id, variantId: variant.id, branchId: br.id };
}

/** Set a branch as the single online-default (clears all others first). */
export async function setOnlineDefaultBranch(
  db: ReturnType<typeof createDbClient>,
  branchId: string,
): Promise<void> {
  // Clear all first (mirrors the app's own invariant enforcement).
  await db.update(branch).set({ isOnlineDefault: false }).where(eq(branch.isOnlineDefault, true));
  await db.update(branch).set({ isOnlineDefault: true }).where(eq(branch.id, branchId));
}

/**
 * Insert a raw branch stock ledger row (opening_balance source). Without
 * variantId the row is variant-less (legacy, product-level); online orders
 * and the public catalogue count stock per size, so pass variantId there.
 */
export async function addBranchStock(
  db: ReturnType<typeof createDbClient>,
  opts: { branchId: string; productId: string; qty: number; variantId?: string },
): Promise<void> {
  const { v4: uuid } = await import("uuid");
  await db.insert(stockLedger).values({
    locationType: "branch",
    locationId: opts.branchId,
    productId: opts.productId,
    variantId: opts.variantId ?? null,
    delta: opts.qty,
    sourceType: "opening_balance",
    sourceId: uuid(),
  });
}

/**
 * Create an active factory holding `qty` bottles of one size (opening_balance
 * ledger row). Pass factoryId to add to an existing factory. Returns its id.
 */
export async function addFactoryStock(
  db: ReturnType<typeof createDbClient>,
  opts: { productId: string; variantId: string; qty: number; factoryId?: string },
): Promise<string> {
  const { v4: uuid } = await import("uuid");
  let factoryId = opts.factoryId;
  if (!factoryId) {
    const [f] = await db.insert(factory).values({ name: `Test Factory ${uuid().slice(0, 6)}` }).returning();
    if (!f) throw new Error("addFactoryStock: factory insert failed");
    factoryId = f.id;
  }
  await db.insert(stockLedger).values({
    locationType: "factory",
    locationId: factoryId,
    productId: opts.productId,
    variantId: opts.variantId,
    delta: opts.qty,
    sourceType: "opening_balance",
    sourceId: uuid(),
  });
  return factoryId;
}

export async function seedUser(
  db: ReturnType<typeof createDbClient>,
  opts: {
    email: string;
    role: AdminRole;
    password?: string;
    branchId?: string | null;
    granted?: Capability[];
    revoked?: Capability[];
  },
): Promise<{ id: string }> {
  const hash = await hashPassword(opts.password ?? "userpassword123");
  const [row] = await db
    .insert(adminUser)
    .values({
      email: opts.email,
      passwordHash: hash,
      role: opts.role,
      branchId: opts.branchId ?? null,
      permissionOverrides: { granted: opts.granted ?? [], revoked: opts.revoked ?? [] },
    })
    .returning();
  if (!row) throw new Error("failed to seed user");
  return row;
}

/**
 * Return a cookie header string for the seeded owner by calling /auth/login on
 * the provided Hono app directly (no extra server needed).
 * The owner must already be seeded (via seedOwner or makeTestApp).
 */
export async function authOwner(
  app: Hono,
): Promise<Record<string, string>> {
  const res = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@example.com", password: "ownerpassword123" }),
  });
  if (!res.ok) throw new Error(`authOwner: login failed ${res.status}`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  return { cookie: setCookie };
}

/**
 * Insert a minimal sale_order row directly into the DB for report-count tests.
 * Creates a dummy branch on demand; uses channel='online', is_preorder=false by default.
 * Pass deliveryState / deliveryFeeNgn to mark the order as a delivery order.
 */
export async function seedOnlineOrder(
  db: ReturnType<typeof createDbClient>,
  opts: {
    status: "confirmed" | "reconcile_needed" | "paid" | "handed_over" | "out_for_delivery" | "delivered" | "cancelled" | "failed";
    deliveryState?: string;
    deliveryFeeNgn?: number;
    branchId?: string;
    isPreorder?: boolean;
    producedAt?: Date | null;
  },
): Promise<{ id: string; saleId: string; branchId: string }> {
  const { v4: uuid } = await import("uuid");

  // Honour a caller-supplied branchId; otherwise reuse/create one.
  let branchId: string;
  if (opts.branchId) {
    branchId = opts.branchId;
  } else {
    const branches = await db.select().from(branch).limit(1);
    if (branches[0]) {
      branchId = branches[0].id;
    } else {
      const [br] = await db
        .insert(branch)
        .values({ name: "Seed Branch", code: `SB-${Date.now()}` })
        .returning();
      if (!br) throw new Error("seedOnlineOrder: branch insert failed");
      branchId = br.id;
    }
  }

  const feeNgn = opts.deliveryFeeNgn ?? 0;
  const [row] = await db
    .insert(saleOrder)
    .values({
      id: uuid(),
      orderNumber: `TEST-${uuid().slice(0, 8).toUpperCase()}`,
      branchId,
      channel: "online",
      status: opts.status,
      subtotalNgn: 2500,
      deliveryFeeNgn: feeNgn,
      totalNgn: 2500 + feeNgn,
      deliveryState: opts.deliveryState ?? null,
      paymentMethod: "transfer",
      paymentStatus: opts.status === "paid" || opts.status === "out_for_delivery" || opts.status === "delivered" || opts.status === "handed_over" ? "paid" : "pending",
      createdAtLocal: new Date(),
      idempotencyKey: uuid(),
      isPreorder: opts.isPreorder ?? false,
      producedAt: opts.producedAt ?? null,
    })
    .returning();
  if (!row) throw new Error("seedOnlineOrder: insert failed");
  return { id: row.id, saleId: row.id, branchId };
}

/**
 * Seed a branch_staff user bound to the given branch, log in via app.request,
 * and return a cookie header map — mirrors authOwner but for branch_staff.
 */
export async function authBranchStaff(
  app: Hono,
  db: ReturnType<typeof createDbClient>,
  opts: { branchId: string },
): Promise<Record<string, string>> {
  const email = `staff-${opts.branchId.slice(0, 8)}@example.com`;
  // Upsert: try insert, skip if already exists (re-login is fine).
  const existing = await db
    .select({ id: adminUser.id })
    .from(adminUser)
    .where(eq(adminUser.email, email))
    .limit(1);
  if (!existing[0]) {
    await seedUser(db, {
      email,
      role: "branch_staff",
      password: "staffpassword123",
      branchId: opts.branchId,
    });
  }
  const res = await app.request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "staffpassword123" }),
  });
  if (!res.ok) throw new Error(`authBranchStaff: login failed ${res.status}`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  return { cookie: setCookie };
}
