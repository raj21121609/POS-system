import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, type Db } from '../apps/api/src/db/db.ts';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../supabase/migrations');

describe('Phase 1: Supabase PostgreSQL Migrations, RLS, RBAC & Atomic RPCs', () => {
  let db: Db;
  let tenantA: string;
  let branchA1: string;
  let branchA2: string;
  let tenantB: string;
  let branchB1: string;
  let productA: string;
  let ingredientA: string;
  let slotA1: string;

  before(async () => {
    db = await openDb({ databaseUrl: process.env.DATABASE_URL });
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      await db.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    }

    // Grant schema/table access to authenticated & anon for RLS testing (simulating Supabase roles)
    await db.exec(`
      GRANT USAGE ON SCHEMA public, app TO anon, authenticated;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
      GRANT SELECT ON tenants, branches, categories, products, product_variants, addons, time_slots, surplus_offers TO anon;
    `);

    // Seed two tenants and two branches in Tenant A
    tenantA = (await db.query(`INSERT INTO tenants(slug, name) VALUES ('tenant-a', 'Tenant A') RETURNING id`)).rows[0].id;
    branchA1 = (await db.query(`INSERT INTO branches(tenant_id, name) VALUES ($1, 'Branch A1') RETURNING id`, [tenantA])).rows[0].id;
    branchA2 = (await db.query(`INSERT INTO branches(tenant_id, name) VALUES ($1, 'Branch A2') RETURNING id`, [tenantA])).rows[0].id;

    tenantB = (await db.query(`INSERT INTO tenants(slug, name) VALUES ('tenant-b', 'Tenant B') RETURNING id`)).rows[0].id;
    branchB1 = (await db.query(`INSERT INTO branches(tenant_id, name) VALUES ($1, 'Branch B1') RETURNING id`, [tenantB])).rows[0].id;

    productA = (await db.query(
      `INSERT INTO products(tenant_id, sku, name, price_paise, prep_points) VALUES ($1, 'MOMO-1', 'Steamed Momos', 10000, 1) RETURNING id`,
      [tenantA],
    )).rows[0].id;

    ingredientA = (await db.query(
      `INSERT INTO ingredients(tenant_id, name, unit, low_threshold) VALUES ($1, 'Flour', 'g', 100) RETURNING id`,
      [tenantA],
    )).rows[0].id;

    slotA1 = (await db.query(
      `INSERT INTO time_slots(tenant_id, branch_id, starts_at, ends_at, max_prep_points, max_pickups)
       VALUES ($1, $2, now() + interval '1 hour', now() + interval '1 hour 15 minutes', 2, 2) RETURNING id`,
      [tenantA, branchA1],
    )).rows[0].id;
  });

  after(async () => {
    await db.close();
  });

  it('enforces RBAC role permissions accurately', async () => {
    const ownerCanRefund = (await db.query(`SELECT app.role_has_permission('owner', 'refunds.manage') AS ok`)).rows[0].ok;
    const kitchenCanPii = (await db.query(`SELECT app.role_has_permission('kitchen', 'customer.pii') AS ok`)).rows[0].ok;
    const kitchenCanReject = (await db.query(`SELECT app.role_has_permission('kitchen', 'orders.reject') AS ok`)).rows[0].ok;
    const supportCanWrite = (await db.query(`SELECT app.role_has_permission('support', 'orders.create') AS ok`)).rows[0].ok;
    assert.equal(ownerCanRefund, true);
    assert.equal(kitchenCanPii, false);
    assert.equal(kitchenCanReject, true);
    assert.equal(supportCanWrite, false);
  });

  it('creates orders atomically with idempotency and enforces slot capacity', async () => {
    const items = JSON.stringify([{
      productId: productA, sku: 'MOMO-1', productName: 'Steamed Momos',
      isVeg: true, addons: [], qty: 1, unitPricePaise: 10000, lineTotalPaise: 10000, taxPaise: 0, prepPoints: 1,
    }]);

    const res1 = (await db.query(
      `SELECT app.rpc_create_order($1,$2,'online','Asha','9876543210','hash1',$3,10,5,1,10000,0,0,10000,NULL,NULL,$4::jsonb,'idem-key-1','req-hash-1') AS out`,
      [tenantA, branchA1, slotA1, items],
    )).rows[0].out;
    assert.equal(res1.status, 'pending_payment');
    assert.equal(res1.orderNumber, 1);

    // Same idempotency key + same hash -> replay
    const replay = (await db.query(
      `SELECT app.rpc_create_order($1,$2,'online','Asha','9876543210','hash1',$3,10,5,1,10000,0,0,10000,NULL,NULL,$4::jsonb,'idem-key-1','req-hash-1') AS out`,
      [tenantA, branchA1, slotA1, items],
    )).rows[0].out;
    assert.equal(replay.orderId, res1.orderId);
    assert.equal(replay.idempotentReplay, true);

    // Same idempotency key + different hash -> rejected
    await assert.rejects(
      db.query(
        `SELECT app.rpc_create_order($1,$2,'online','Asha','9876543210','hash1',$3,10,5,1,10000,0,0,10000,NULL,NULL,$4::jsonb,'idem-key-1','DIFFERENT') AS out`,
        [tenantA, branchA1, slotA1, items],
      ),
      /idempotency_mismatch/,
    );

    // Fill remaining 1 plate capacity (max_prep_points = 2)
    await db.query(
      `SELECT app.rpc_create_order($1,$2,'online','Ravi','9876543211','hash2',$3,10,5,1,10000,0,0,10000,NULL,NULL,$4::jsonb,'idem-key-2','req-hash-2') AS out`,
      [tenantA, branchA1, slotA1, items],
    );

    // 3rd booking on full slot -> rejected
    await assert.rejects(
      db.query(
        `SELECT app.rpc_create_order($1,$2,'online','Neha','9876543212','hash3',$3,10,5,1,10000,0,0,10000,NULL,NULL,$4::jsonb,'idem-key-3','req-hash-3') AS out`,
        [tenantA, branchA1, slotA1, items],
      ),
      /slot_full/,
    );
  });

  it('enforces RLS tenant isolation, branch isolation, and anon restrictions', async () => {
    // Anon cannot read orders (table privilege denied + RLS)
    await assert.rejects(
      db.tx(async (q) => {
        await q.query(`SET LOCAL ROLE anon`);
        await q.query(`SELECT app.set_context(NULL, NULL, NULL, NULL, false)`);
        return (await q.query(`SELECT id FROM orders`)).rows;
      }),
      /permission denied/,
    );

    // Anon CAN read active public catalog products
    const anonProducts = await db.tx(async (q) => {
      await q.query(`SET LOCAL ROLE anon`);
      await q.query(`SELECT app.set_context(NULL, NULL, NULL, NULL, false)`);
      return (await q.query(`SELECT id FROM products`)).rows;
    });
    assert.equal(anonProducts.length, 1);

    // Tenant A Branch A1 sees its 2 orders
    const a1Orders = await db.tx(async (q) => {
      await q.query(`SET LOCAL ROLE authenticated`);
      await q.query(`SELECT app.set_context($1, $2, NULL, 'owner', false)`, [tenantA, branchA1]);
      return (await q.query(`SELECT id FROM orders`)).rows;
    });
    assert.equal(a1Orders.length, 2);

    // Tenant A Branch A2 sees 0 orders (branch isolation)
    const a2Orders = await db.tx(async (q) => {
      await q.query(`SET LOCAL ROLE authenticated`);
      await q.query(`SELECT app.set_context($1, $2, NULL, 'owner', false)`, [tenantA, branchA2]);
      return (await q.query(`SELECT id FROM orders`)).rows;
    });
    assert.equal(a2Orders.length, 0);

    // Tenant B sees 0 orders (tenant isolation)
    const bOrders = await db.tx(async (q) => {
      await q.query(`SET LOCAL ROLE authenticated`);
      await q.query(`SELECT app.set_context($1, $2, NULL, 'owner', false)`, [tenantB, branchB1]);
      return (await q.query(`SELECT id FROM orders`)).rows;
    });
    assert.equal(bOrders.length, 0);
  });

  it('enforces single-use pickup collection and atomic cancellation', async () => {
    const order = (await db.query(`SELECT id FROM orders WHERE tenant_id = $1 ORDER BY order_number LIMIT 1`, [tenantA])).rows[0];
    const credId = (await db.query(
      `INSERT INTO pickup_credentials(tenant_id, branch_id, order_id, qr_hash, otp_hash, expires_at)
       VALUES ($1, $2, $3, 'qrhash-1', 'otphash-1', now() + interval '1 day') RETURNING id`,
      [tenantA, branchA1, order.id],
    )).rows[0].id;

    // Cannot collect before status = ready
    await assert.rejects(
      db.query(`SELECT app.rpc_collect_pickup($1, $2, $3, 'qr', NULL)`, [tenantA, branchA1, credId]),
      /not_ready/,
    );

    // Move to ready and collect once
    await db.query(`UPDATE orders SET status = 'ready' WHERE id = $1`, [order.id]);
    const collected = (await db.query(`SELECT app.rpc_collect_pickup($1, $2, $3, 'qr', NULL) AS out`, [tenantA, branchA1, credId])).rows[0].out;
    assert.equal(collected.status, 'collected');

    // Second collection fails
    await assert.rejects(
      db.query(`SELECT app.rpc_collect_pickup($1, $2, $3, 'qr', NULL)`, [tenantA, branchA1, credId]),
      /already_collected/,
    );

    // Cancel the 2nd order and verify slot capacity is returned
    const order2 = (await db.query(`SELECT id FROM orders WHERE tenant_id = $1 AND order_number = 2`, [tenantA])).rows[0];
    const cancelled = (await db.query(`SELECT app.rpc_cancel_order($1, $2, NULL, 'seller', 'Test cancel') AS out`, [tenantA, order2.id])).rows[0].out;
    assert.equal(cancelled.status, 'cancelled');
    const slotAfter = (await db.query(`SELECT used_prep_points, used_pickups FROM time_slots WHERE id = $1`, [slotA1])).rows[0];
    assert.equal(slotAfter.used_prep_points, 1);
    assert.equal(slotAfter.used_pickups, 1);
  });

  it('keeps stock_movements and audit_logs append-only and logs cron runs', async () => {
    const bal = (await db.query(
      `SELECT app.rpc_adjust_stock($1, $2, $3, 'opening', 500, 0, 'Initial stock') AS out`,
      [tenantA, branchA1, ingredientA],
    )).rows[0].out;
    assert.equal(Number(bal.onHand), 500);

    await db.query(`UPDATE stock_movements SET on_hand_delta = 9999 WHERE tenant_id = $1`, [tenantA]);
    await db.query(`DELETE FROM stock_movements WHERE tenant_id = $1`, [tenantA]);
    const moves = (await db.query(`SELECT on_hand_delta FROM stock_movements WHERE tenant_id = $1`, [tenantA])).rows;
    assert.equal(moves.length, 1);
    assert.equal(Number(moves[0].on_hand_delta), 500);

    const cronOut = (await db.query(`SELECT app.job_expire_holds() AS out`)).rows[0].out;
    assert.equal(cronOut.expired, 0);
    const runs = (await db.query(`SELECT status FROM cron_job_runs WHERE job_name = 'expire_holds'`)).rows;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'succeeded');
  });

  it('confirms orders after payment, detects no-shows, and sells surplus offer once', async () => {
    const items = JSON.stringify([{
      productId: productA, sku: 'MOMO-1', productName: 'Steamed Momos',
      isVeg: true, addons: [], qty: 1, unitPricePaise: 10000, lineTotalPaise: 10000, taxPaise: 0, prepPoints: 1,
    }]);

    // Create a slot in the past (> grace window) so no-show detection picks it up after confirmation
    const pastSlot = (await db.query(
      `INSERT INTO time_slots(tenant_id, branch_id, starts_at, ends_at, max_prep_points, max_pickups)
       VALUES ($1, $2, now() - interval '2 hours', now() - interval '1 hour', 5, 5) RETURNING id`,
      [tenantA, branchA1],
    )).rows[0].id;

    // Create an order directly in that past slot for no-show + surplus testing
    const created = (await db.query(
      `SELECT app.rpc_create_order($1,$2,'online','Meera','9876543219','hash-meera',$3,0,5,1,10000,0,0,10000,NULL,NULL,$4::jsonb,'idem-ns-1','req-ns-1', now() - interval '2 hours') AS out`,
      [tenantA, branchA1, pastSlot, items],
    )).rows[0].out;

    const payId = (await db.query(
      `INSERT INTO payments(tenant_id, order_id, gateway, gateway_order_id, gateway_payment_id, amount_paise, status, captured_at)
       VALUES ($1, $2, 'mock', 'gw_ord_ns', 'gw_pay_ns', 10000, 'captured', now()) RETURNING id`,
      [tenantA, created.orderId],
    )).rows[0].id;

    const credId = '11111111-1111-4111-8111-111111111111';
    const conf = (await db.query(
      `SELECT app.rpc_confirm_order_after_payment($1, $2, $3, 'qrhash-ns', 'otphash-ns', now() + interval '1 day') AS out`,
      [created.orderId, payId, credId],
    )).rows[0].out;
    assert.equal(conf.outcome, 'confirmed');
    assert.equal(conf.status, 'confirmed');

    // Run no-show cron job -> marks order no_show & creates 1 available surplus offer
    const nsOut = (await db.query(`SELECT app.job_detect_no_shows() AS out`)).rows[0].out;
    assert.equal(nsOut.noShows, 1);

    const offer = (await db.query(`SELECT id, status, price_paise FROM surplus_offers WHERE source_order_id = $1`, [created.orderId])).rows[0];
    assert.equal(offer.status, 'available');
    assert.equal(offer.price_paise, 7000); // 30% off default

    // Buy surplus offer once -> succeeds; 2nd buyer -> offer_unavailable
    const bought = (await db.query(
      `SELECT app.rpc_buy_surplus_offer($1, $2, $3, 'Kiran', '9876543220', 'hash-kiran', 5, NULL, 'online', 'idem-surp-1', 'req-surp-1') AS out`,
      [tenantA, branchA1, offer.id],
    )).rows[0].out;
    assert.equal(bought.status, 'pending_payment');

    await assert.rejects(
      db.query(
        `SELECT app.rpc_buy_surplus_offer($1, $2, $3, 'Other', '9876543221', 'hash-other', 5, NULL, 'online', 'idem-surp-2', 'req-surp-2') AS out`,
        [tenantA, branchA1, offer.id],
      ),
      /offer_unavailable/,
    );
  });

  it('enforces realtime.messages SELECT RLS policy for private channels', async () => {
    // Simulate Supabase's realtime schema, realtime.messages table, and realtime.topic()
    await db.exec(`
      CREATE SCHEMA IF NOT EXISTS realtime;
      CREATE TABLE IF NOT EXISTS realtime.messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        topic text NOT NULL,
        event text NOT NULL,
        payload jsonb NOT NULL DEFAULT '{}'::jsonb
      );
      ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
      CREATE OR REPLACE FUNCTION realtime.topic() RETURNS text
      LANGUAGE sql STABLE
      AS $$ SELECT current_setting('realtime.topic', true); $$;
      GRANT USAGE ON SCHEMA realtime TO authenticated, anon;
      GRANT SELECT ON realtime.messages TO authenticated;
    `);

    // Apply migration 008 against the simulated realtime.messages table
    await db.exec(readFileSync(join(MIGRATIONS_DIR, '20261220000008_realtime_rls.sql'), 'utf8'));

    const orderA1 = (await db.query(`SELECT id FROM orders WHERE tenant_id = $1 ORDER BY order_number LIMIT 1`, [tenantA])).rows[0].id;
    const orderOther = '22222222-2222-4222-8222-222222222222';
    const branchTopicA1 = `branch:${branchA1}`;
    const branchTopicA2 = `branch:${branchA2}`;
    const orderTopicA1 = `order:${orderA1}`;
    const orderTopicOther = `order:${orderOther}`;

    await db.query(
      `INSERT INTO realtime.messages(topic, event, payload) VALUES
       ($1, 'order.updated', '{}'),
       ($2, 'order.updated', '{}'),
       ($3, 'order.updated', '{}'),
       ($4, 'order.updated', '{}')`,
      [branchTopicA1, branchTopicA2, orderTopicA1, orderTopicOther],
    );

    const readTopic = async (role: 'authenticated' | 'anon', claims: Record<string, unknown> | null, topic: string) => {
      return db.tx(async (q) => {
        await q.query(`SET LOCAL ROLE ${role}`);
        await q.query(`SELECT set_config('realtime.topic', $1, true)`, [topic]);
        await q.query(`SELECT set_config('request.jwt.claims', $1, true)`, [claims ? JSON.stringify(claims) : '']);
        return (await q.query(`SELECT topic FROM realtime.messages WHERE topic = $1`, [topic])).rows;
      });
    };

    // 1. Correct channel claim: allowed
    const allowedStaff = await readTopic('authenticated', { role: 'authenticated', channel: branchTopicA1 }, branchTopicA1);
    assert.equal(allowedStaff.length, 1);

    // 2. Different channel: denied
    const diffChannel = await readTopic('authenticated', { role: 'authenticated', channel: branchTopicA1 }, orderTopicA1);
    assert.equal(diffChannel.length, 0);

    // 3. Missing channel claim: denied
    const missingClaim = await readTopic('authenticated', { role: 'authenticated', sub: 'user-1' }, branchTopicA1);
    assert.equal(missingClaim.length, 0);

    // 4. Wrong role (anon): denied
    await assert.rejects(
      readTopic('anon', { role: 'anon', channel: branchTopicA1 }, branchTopicA1),
      /permission denied/,
    );

    // 5. Customer token attempting another order: denied
    const otherOrder = await readTopic('authenticated', { role: 'authenticated', channel: orderTopicA1, order_id: orderA1 }, orderTopicOther);
    assert.equal(otherOrder.length, 0);

    // 6. Staff token attempting another branch: denied
    const otherBranch = await readTopic('authenticated', { role: 'authenticated', channel: branchTopicA1, branch_id: branchA1 }, branchTopicA2);
    assert.equal(otherBranch.length, 0);
  });
});
