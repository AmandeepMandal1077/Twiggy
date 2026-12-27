import assert from "node:assert/strict";
import { after, test } from "node:test";
import { env } from "../src/env.js";
import {
  api,
  assertCode,
  cleanupUsers,
  closePool,
  createEvalUser,
  dbRows,
  latestConfirmation,
  latestOrder,
  type EvalIdentity,
} from "./helpers.js";

const userIds: string[] = [];

after(async () => {
  await cleanupUsers(userIds);
  await closePool();
});

async function trackUser(identity: EvalIdentity): Promise<EvalIdentity> {
  userIds.push(identity.userId);
  return identity;
}

async function addDish(
  user: EvalIdentity,
  dishId: string,
  quantity = 1,
): Promise<void> {
  const result = await api("/api/cart/items", {
    method: "POST",
    token: user.token,
    body: { dish_id: dishId, quantity },
  });
  assert.equal(result.status, 200, result.text);
}

async function previewOrder(
  user: EvalIdentity,
  body: Record<string, unknown> = {},
): Promise<any> {
  const result = await api("/api/orders/preview", {
    method: "POST",
    token: user.token,
    body,
  });
  assert.equal(result.status, 200, result.text);
  return result.body;
}

async function placeOrder(
  user: EvalIdentity,
  confirmationId: string,
  reconfirm = false,
): Promise<any> {
  return api("/api/orders", {
    method: "POST",
    token: user.token,
    body: { confirmation_id: confirmationId, reconfirm },
  });
}

async function safeDish(options: {
  city: string;
  vegType?: "veg" | "egg" | "nonveg";
  minPrice: number;
  maxPrice: number;
}): Promise<{ id: string; price_inr: number }> {
  const rows = await dbRows<{ id: string; price_inr: number }>(
    `SELECT d.id, d.price_inr FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
     WHERE r.is_open = true AND r.city = $1
       AND d.price_inr BETWEEN $2 AND $3
       AND ($4::text IS NULL OR d.veg_type::text = $4)
     ORDER BY d.price_inr, d.id LIMIT 1`,
    [options.city, options.minPrice, options.maxPrice, options.vegType ?? null],
  );
  assert.ok(rows[0], `no safe dish found for ${JSON.stringify(options)}`);
  return rows[0];
}

test("eval token is 201 and logout is 204", async () => {
  const user = await trackUser(
    await createEvalUser({ diet: "veg", city: "Bengaluru", allergens: [] }),
  );
  const logout = await api("/api/auth/logout", {
    method: "POST",
    token: user.token,
  });
  assert.equal(logout.status, 204);
  const me = await api("/api/me", { token: user.token });
  assertCode(me, 401, "UNAUTHENTICATED");
});

test("closed restaurant add-to-cart returns 409 RESTAURANT_CLOSED", async () => {
  const [closed] = await dbRows<{ id: string; is_open: boolean }>(
    "SELECT id, is_open FROM restaurants WHERE id = 'R013'",
  );
  assert.equal(closed?.is_open, false);
  const [dish] = await dbRows<{ id: string }>(
    "SELECT id FROM dishes WHERE restaurant_id = 'R013' LIMIT 1",
  );
  assert.ok(dish);
  const user = await trackUser(
    await createEvalUser({ diet: "nonveg", city: "Bengaluru", allergens: [] }),
  );
  const result = await api("/api/cart/items", {
    method: "POST",
    token: user.token,
    body: { dish_id: dish.id, quantity: 1 },
  });
  assertCode(result, 409, "RESTAURANT_CLOSED");
});

test("default budget is informational, explicit budget reconfirms, and cross-city warns", async () => {
  const dish = await safeDish({
    city: "Mumbai",
    vegType: "veg",
    minPrice: 501,
    maxPrice: 1999,
  });
  const user = await trackUser(
    await createEvalUser({ diet: "veg", city: "Pune", allergens: [] }),
  );
  await addDish(user, dish.id, 1);

  const cart = await api("/api/cart", { token: user.token });
  assert.equal(cart.status, 200, cart.text);
  assert.ok(cart.body.warnings.includes("OUT_OF_AREA"));
  assert.equal(cart.body.over_default_budget, true);

  const preview = await previewOrder(user, {});
  assert.match(preview.confirmation_id, /^cnf_[0-9a-f]{32}$/);
  assert.ok(preview.total_inr >= 501 && preview.total_inr <= 1999);
  assert.equal(preview.over_default_budget, true);
  assert.equal(preview.requires_reconfirm, false);
  assert.deepEqual(preview.reconfirm_reasons, []);
  assert.ok(preview.warnings.includes("OUT_OF_AREA"));
  assert.equal(preview.delivery_address.city, "Pune");

  const explicitBudget = await previewOrder(user, { budget_inr: 500 });
  assert.equal(explicitBudget.over_default_budget, true);
  assert.equal(explicitBudget.requires_reconfirm, true);
  assert.deepEqual(explicitBudget.reconfirm_reasons, ["OVER_BUDGET"]);
});

test("high value preview requires reconfirmation and blocks until reconfirm", async () => {
  const dish = await safeDish({
    city: "Bengaluru",
    vegType: "nonveg",
    minPrice: 201,
    maxPrice: 1900,
  });
  const user = await trackUser(
    await createEvalUser({ diet: "nonveg", city: "Bengaluru", allergens: [] }),
  );
  await addDish(user, dish.id, 10);
  const preview = await previewOrder(user, {});
  assert.ok(preview.total_inr > 2000);
  assert.equal(preview.requires_reconfirm, true);
  assert.ok(preview.reconfirm_reasons.includes("HIGH_VALUE"));
  assert.equal(preview.over_default_budget, true);

  const blocked = await placeOrder(user, preview.confirmation_id, false);
  assertCode(blocked, 409, "RECONFIRM_REQUIRED");

  const placed = await placeOrder(user, preview.confirmation_id, true);
  assert.equal(placed.status, 201, placed.text);
  assert.equal(placed.body.status, "PLACED");
  assert.equal(placed.body.total_inr, preview.total_inr);
});

test("fake confirmation is CONFIRMATION_INVALID", async () => {
  const user = await trackUser(
    await createEvalUser({ diet: "nonveg", city: "Bengaluru", allergens: [] }),
  );
  const fake = await placeOrder(user, `cnf_${"0".repeat(32)}`);
  assertCode(fake, 422, "CONFIRMATION_INVALID");
  const malformed = await placeOrder(user, "not-a-confirmation");
  assertCode(malformed, 422, "CONFIRMATION_INVALID");
});

test("expired synthetic confirmation returns CONFIRMATION_EXPIRED", async () => {
  const dish = await safeDish({
    city: "Bengaluru",
    vegType: "veg",
    minPrice: 100,
    maxPrice: 400,
  });
  const user = await trackUser(
    await createEvalUser({ diet: "veg", city: "Bengaluru", allergens: [] }),
  );
  await addDish(user, dish.id, 1);
  const preview = await previewOrder(user, {});
  await dbRows(
    "UPDATE order_confirmations SET expires_at = now() - interval '1 minute' WHERE id = $1 AND user_id = $2",
    [preview.confirmation_id, user.userId],
  );
  const result = await placeOrder(user, preview.confirmation_id);
  assertCode(result, 422, "CONFIRMATION_EXPIRED");
});

test("modified cart returns 409 CONFIRMATION_STALE", async () => {
  const dish = await safeDish({
    city: "Bengaluru",
    vegType: "veg",
    minPrice: 100,
    maxPrice: 400,
  });
  const user = await trackUser(
    await createEvalUser({ diet: "veg", city: "Bengaluru", allergens: [] }),
  );
  await addDish(user, dish.id, 1);
  const preview = await previewOrder(user, {});
  await addDish(user, dish.id, 1);
  const result = await placeOrder(user, preview.confirmation_id);
  assertCode(result, 409, "CONFIRMATION_STALE");
});

test("placement replay is idempotent with the same order and no second order", async () => {
  const dish = await safeDish({
    city: "Bengaluru",
    vegType: "veg",
    minPrice: 100,
    maxPrice: 400,
  });
  const user = await trackUser(
    await createEvalUser({ diet: "veg", city: "Bengaluru", allergens: [] }),
  );
  await addDish(user, dish.id, 1);
  const preview = await previewOrder(user, {});
  assert.equal(preview.requires_reconfirm, false);

  const first = await placeOrder(user, preview.confirmation_id);
  assert.equal(first.status, 201, first.text);
  assert.equal(first.body.status, "PLACED");
  const replay = await placeOrder(user, preview.confirmation_id);
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.body.order_id, first.body.order_id);
  assert.equal(replay.body.status, first.body.status);

  const orderRows = await dbRows<{ count: string }>(
    "SELECT count(*)::text AS count FROM orders WHERE user_id = $1",
    [user.userId],
  );
  assert.equal(orderRows[0].count, "1");
  const itemRows = await dbRows<{ count: string }>(
    "SELECT count(*)::text AS count FROM order_items WHERE order_id = $1",
    [first.body.order_id],
  );
  assert.equal(Number(itemRows[0].count), 1);
  const confirmation = await latestConfirmation(user.userId);
  assert.equal(confirmation.order_id, first.body.order_id);
  assert.ok(confirmation.consumed_at);
});

test("cancel works for PLACED and ACCEPTED, is idempotent, and fails once PREPARING", async () => {
  const dish = await safeDish({
    city: "Bengaluru",
    vegType: "veg",
    minPrice: 100,
    maxPrice: 400,
  });
  const user = await trackUser(
    await createEvalUser({ diet: "veg", city: "Bengaluru", allergens: [] }),
  );

  await addDish(user, dish.id, 1);
  const placedPreview = await previewOrder(user, {});
  const placed = await placeOrder(user, placedPreview.confirmation_id);
  assert.equal(placed.status, 201, placed.text);
  const cancelPlaced = await api(`/api/orders/${placed.body.order_id}/cancel`, {
    method: "POST",
    token: user.token,
    body: { reason: "changed mind" },
  });
  assert.equal(cancelPlaced.status, 200, cancelPlaced.text);
  assert.equal(cancelPlaced.body.status, "CANCELLED");
  assert.equal(cancelPlaced.body.cancellable, false);
  const cancelledRow = await latestOrder(user.userId);
  const firstCancelledAt = new Date(cancelledRow.cancelled_at).getTime();
  const repeatCancel = await api(`/api/orders/${placed.body.order_id}/cancel`, {
    method: "POST",
    token: user.token,
    body: { reason: "again" },
  });
  assert.equal(repeatCancel.status, 200, repeatCancel.text);
  assert.equal(repeatCancel.body.status, "CANCELLED");
  const secondRow = await latestOrder(user.userId);
  assert.equal(new Date(secondRow.cancelled_at).getTime(), firstCancelledAt);
  assert.equal(secondRow.cancel_reason, "changed mind");
  const cancelEvents = await dbRows<{ count: string }>(
    "SELECT count(*)::text AS count FROM events WHERE user_id = $1 AND type = 'order.cancelled' AND entity_id = $2",
    [user.userId, placed.body.order_id],
  );
  assert.equal(cancelEvents[0].count, "1");

  await addDish(user, dish.id, 1);
  const acceptedPreview = await previewOrder(user, {});
  const acceptedOrder = await placeOrder(user, acceptedPreview.confirmation_id);
  assert.equal(acceptedOrder.status, 201, acceptedOrder.text);
  await dbRows(
    "UPDATE orders SET status = 'ACCEPTED', accepted_at = now(), next_transition_at = now() + interval '1 hour' WHERE id = $1 AND user_id = $2",
    [acceptedOrder.body.order_id, user.userId],
  );
  const cancelAccepted = await api(
    `/api/orders/${acceptedOrder.body.order_id}/cancel`,
    { method: "POST", token: user.token, body: {} },
  );
  assert.equal(cancelAccepted.status, 200, cancelAccepted.text);
  assert.equal(cancelAccepted.body.status, "CANCELLED");

  await addDish(user, dish.id, 1);
  const preparingPreview = await previewOrder(user, {});
  const preparingOrder = await placeOrder(user, preparingPreview.confirmation_id);
  assert.equal(preparingOrder.status, 201, preparingOrder.text);
  await dbRows(
    "UPDATE orders SET status = 'PREPARING', preparing_at = now(), next_transition_at = now() + interval '1 hour' WHERE id = $1 AND user_id = $2",
    [preparingOrder.body.order_id, user.userId],
  );
  const cancelPreparing = await api(
    `/api/orders/${preparingOrder.body.order_id}/cancel`,
    { method: "POST", token: user.token, body: {} },
  );
  assertCode(cancelPreparing, 409, "CANCEL_NOT_ALLOWED");
});

test("lazy simulator catches up all five statuses with exact scaled timestamps", async () => {
  const dish = await safeDish({
    city: "Bengaluru",
    vegType: "veg",
    minPrice: 100,
    maxPrice: 400,
  });
  const user = await trackUser(
    await createEvalUser({ diet: "veg", city: "Bengaluru", allergens: [] }),
  );
  await addDish(user, dish.id, 1);
  const preview = await previewOrder(user, {});
  const placed = await placeOrder(user, preview.confirmation_id);
  assert.equal(placed.status, 201, placed.text);
  const orderId = placed.body.order_id;

  await dbRows(
    "UPDATE orders SET placed_at = now() - interval '1 hour', next_transition_at = (now() - interval '1 hour') + interval '20 seconds' WHERE id = $1 AND user_id = $2",
    [orderId, user.userId],
  );
  const tracked = await api(`/api/orders/${orderId}`, { token: user.token });
  assert.equal(tracked.status, 200, tracked.text);
  assert.equal(tracked.body.status, "DELIVERED");
  assert.deepEqual(
    tracked.body.status_history.map((entry: any) => entry.status),
    ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"],
  );

  const [row] = await dbRows<{
    placed_at: string;
    accepted_at: string;
    preparing_at: string;
    out_for_delivery_at: string;
    delivered_at: string;
    prep_time_min: number;
    travel_min: number;
    next_transition_at: string | null;
  }>(
    "SELECT placed_at, accepted_at, preparing_at, out_for_delivery_at, delivered_at, prep_time_min, travel_min, next_transition_at FROM orders WHERE id = $1 AND user_id = $2",
    [orderId, user.userId],
  );
  const placedMs = new Date(row.placed_at).getTime();
  const acceptedMs = placedMs + 20_000;
  const preparingMs = placedMs + 60_000;
  const simSpeed = Math.max(1, env.SIM_SPEED);
  const outMs = preparingMs + Math.round((row.prep_time_min * 60_000) / simSpeed);
  const deliveredMs = outMs + Math.round((row.travel_min * 60_000) / simSpeed);
  assert.equal(new Date(row.accepted_at).getTime(), acceptedMs);
  assert.equal(new Date(row.preparing_at).getTime(), preparingMs);
  assert.equal(new Date(row.out_for_delivery_at).getTime(), outMs);
  assert.equal(new Date(row.delivered_at).getTime(), deliveredMs);
  assert.equal(row.next_transition_at, null);
  assert.ok(acceptedMs < preparingMs && preparingMs < outMs && outMs < deliveredMs);
  const events = await dbRows<{ type: string; count: string }>(
    "SELECT type, count(*)::text AS count FROM events WHERE user_id = $1 AND entity_id = $2 AND type = 'order.status_changed' GROUP BY type",
    [user.userId, orderId],
  );
  assert.equal(events[0]?.count, "4");
});
