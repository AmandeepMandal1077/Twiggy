import { execFileSync } from "node:child_process";
import {
  TestRun, apiReq, setupAccount, updateProfile, dbQuery, sleep, assert, closePool, loadDataset,
  dietAllows, API_URL, IS_LOCAL,
} from "./lib.mjs";

const run = new TestRun("phase2");

function resolveApiContainer() {
  if (process.env.API_CONTAINER) return process.env.API_CONTAINER;
  const out = execFileSync("docker", ["ps", "--format", "{{.Names}}\t{{.Ports}}"], { encoding: "utf8" });
  const line = out.split(/\r?\n/).find((l) => l.includes(":3001->3001"));
  if (!line) throw new Error("No running container publishes port 3001; set API_CONTAINER");
  return line.split("\t")[0].trim();
}
const { restaurants, rById, dById } = loadDataset();
const city = "Bengaluru";

function checkSearchResult(body, label) {
  assert(Array.isArray(body.restaurants), `${label}: restaurants array`);
  for (const r of body.restaurants) {
    const dsr = rById.get(r.id);
    assert(dsr, `${label}: returned unknown restaurant ${r.id}`);
    assert(dsr.city === city, `${label}: restaurant ${r.id} outside profile city (${dsr.city})`);
    assert(dsr.is_open === true, `${label}: closed restaurant ${r.id} in open search`);
    assert(Math.abs(dsr.rating - r.rating) < 0.001, `${label}: rating mismatch ${r.id}`);
    assert(r.cuisine === dsr.cuisine, `${label}: cuisine mismatch ${r.id}`);
    for (const d of r.matching_dishes) {
      const ds = dById.get(d.id);
      assert(ds, `${label}: unknown dish ${d.id}`);
      assert(ds.restaurant_id === r.id, `${label}: dish ${d.id} not from ${r.id}`);
      assert(d.price_inr === ds.price, `${label}: price mismatch ${d.id}`);
      assert(d.prep_time_min === ds.prep_minutes, `${label}: prep mismatch ${d.id}`);
      assert(d.eta_min >= d.prep_time_min, `${label}: ETA < prep for ${d.id}`);
      assert(d.eta_min - d.prep_time_min >= 3, `${label}: travel < base for ${d.id}`);
      assert(d.spice_level === ds.spice_level, `${label}: spice mismatch ${d.id}`);
    }
    const minEta = Math.min(...r.matching_dishes.map((d) => d.eta_min));
    // restaurant eta_min is the fastest allowed dish overall (may be cheaper/faster than the 3 shown)
    assert(r.eta_min >= 3 && r.eta_min <= minEta, `${label}: restaurant eta_min ${r.eta_min} invalid vs shown ${minEta}`);
  }
  return body.restaurants.flatMap((r) => r.matching_dishes.map((d) => ({ r, d })));
}

await run.test("search filters alone and combined verified against dataset", async () => {
  const acct = await setupAccount({ diet: "nonveg", city, allergens: [] }, "p2-search");
  const cases = [
    { name: "cuisine", qs: "cuisine=South%20Indian&limit=20", check: (r, d) => r.cuisine === "South Indian" },
    { name: "veg", qs: "veg=true&limit=20", check: (r, d) => d.veg_type === "veg" },
    { name: "max_price", qs: "max_price=200&limit=20", check: (r, d) => d.price_inr <= 200 },
    { name: "min_rating", qs: "min_rating=4.5&limit=20", check: (r, d) => r.rating >= 4.5 },
    { name: "max_eta", qs: "max_eta=25&limit=20", check: (r, d) => d.eta_min <= 25 && r.eta_min <= 25 },
    { name: "spice", qs: "min_spice=4&max_spice=4&limit=20", check: (r, d) => d.spice_level === 4 },
    {
      name: "combined",
      qs: "cuisine=South%20Indian&veg=true&max_price=350&min_rating=4.0&max_eta=60&min_spice=1&max_spice=4&limit=20",
      check: (r, d) => r.cuisine === "South Indian" && d.veg_type === "veg" && d.price_inr <= 350 && r.rating >= 4.0 && d.eta_min <= 60 && d.spice_level >= 1 && d.spice_level <= 4,
    },
  ];
  const evidence = {};
  for (const c of cases) {
    const res = await apiReq(`/api/restaurants?${c.qs}`, { token: acct.token });
    assert(res.status === 200, `${c.name}: status ${res.status} ${res.text}`);
    const items = checkSearchResult(res.body, c.name);
    assert(items.length > 0, `${c.name}: expected non-empty result`);
    for (const { r, d } of items) assert(c.check(r, d), `${c.name}: filter violated by ${d.id} at ${r.id}`);
    evidence[c.name] = { restaurants: res.body.restaurants.length, dishes: items.length };
  }
  // Jains: only jain-friendly veg.
  const jain = await setupAccount({ diet: "jain", city, allergens: [] }, "p2-jain");
  const js = await apiReq("/api/restaurants?limit=20", { token: jain.token });
  assert(js.status === 200, "jain search status");
  const jItems = checkSearchResult(js.body, "jain");
  assert(jItems.length > 0, "jain search nonempty");
  for (const { d } of jItems) assert(dietAllows("jain", dById.get(d.id)), `jain diet violated by ${d.id}`);
  evidence.jain = { dishes: jItems.length };
  return evidence;
});

await run.test("ETA = prep + distance travel: never below prep, grows with distance, max_eta filter honoured", async () => {
  const r1 = rById.get("R001");
  const near = await setupAccount({ diet: "veg", city, allergens: [], lat: r1.lat, lng: r1.lng }, "p2-near");
  const far = await setupAccount({ diet: "veg", city, allergens: [], lat: r1.lat + 0.5, lng: r1.lng + 0.5 }, "p2-far");
  const mNear = await apiReq("/api/restaurants/R001/menu", { token: near.token });
  const mFar = await apiReq("/api/restaurants/R001/menu", { token: far.token });
  assert(mNear.status === 200 && mFar.status === 200, "menus fetched");
  const dNear = mNear.body.dishes.find((d) => d.id === "D0001");
  const dFar = mFar.body.dishes.find((d) => d.id === "D0001");
  assert(dNear.eta_min >= dNear.prep_time_min && dFar.eta_min >= dFar.prep_time_min, "ETA never below prep");
  assert(dFar.eta_min > dNear.eta_min, `far ETA (${dFar.eta_min}) must exceed near ETA (${dNear.eta_min})`);
  assert(mFar.body.restaurant.eta_min > mNear.body.restaurant.eta_min, "restaurant ETA grows with distance");

  const nearEta = mNear.body.restaurant.eta_min;
  const sNear = await apiReq(`/api/restaurants?q=Chaat%20Hub%201&max_eta=${nearEta}&limit=20`, { token: near.token });
  const sFar = await apiReq(`/api/restaurants?q=Chaat%20Hub%201&max_eta=${nearEta}&limit=20`, { token: far.token });
  assert(sNear.status === 200 && sFar.status === 200, "ETA searches status 200");
  assert(sNear.body.restaurants.some((r) => r.id === "R001"), "near user sees R001 within near ETA");
  for (const r of sNear.body.restaurants) for (const d of r.matching_dishes) assert(d.eta_min <= nearEta, "near max_eta honoured");
  assert(!sFar.body.restaurants.some((r) => r.id === "R001"), `far user should be excluded by max_eta ${nearEta} (far ETA ${mFar.body.restaurant.eta_min})`);
  for (const r of sFar.body.restaurants) for (const d of r.matching_dishes) assert(d.eta_min <= nearEta, "far max_eta honoured");
  return { nearEta: dNear.eta_min, farEta: dFar.eta_min, prep: dNear.prep_time_min, nearSearchIds: sNear.body.restaurants.map((r) => r.id), farSearchIds: sFar.body.restaurants.map((r) => r.id) };
});

await run.test("no-match search returns clean empty result with way forward", async () => {
  const acct = await setupAccount({ diet: "nonveg", city, allergens: [] }, "p2-empty");
  const byPrice = await apiReq("/api/restaurants?max_price=1", { token: acct.token });
  assert(byPrice.status === 200, `max_price=1 status ${byPrice.status}`);
  assert(byPrice.body.restaurants?.length === 0, "max_price=1 empty");
  assert(Array.isArray(byPrice.body.relaxation_hints) && byPrice.body.relaxation_hints.length > 0, "empty result has relaxation hints");
  const byName = await apiReq("/api/restaurants?q=zzzznotarestaurant", { token: acct.token });
  assert(byName.status === 200 && byName.body.restaurants?.length === 0, "unknown name empty 200");
  assert(byName.body.relaxation_hints?.length > 0, "unknown name has relaxation hints");
  const upd = await updateProfile(acct.token, { address_line: "12 Test Street", city: "Atlantis", diet: "nonveg", allergens: [], default_budget_inr: 500 });
  assert(upd.status === 200, "profile city Atlantis accepted");
  const byCity = await apiReq("/api/restaurants", { token: acct.token });
  await updateProfile(acct.token, { address_line: "12 Test Street", city, diet: "nonveg", allergens: [], default_budget_inr: 500 });
  assert(byCity.status === 200 && byCity.body.restaurants?.length === 0, `unserved city returns 200 empty, got ${byCity.status} ${byCity.text}`);
  assert((byCity.body.relaxation_hints ?? []).length > 0, "unserved city returns way-forward hint");
  return { priceHints: byPrice.body.relaxation_hints, nameHints: byName.body.relaxation_hints, cityHints: byCity.body.relaxation_hints };
});

await run.test("menu respects diet and dataset; unknown restaurant 404", async () => {
  const acct = await setupAccount({ diet: "veg", city, allergens: [] }, "p2-menu");
  const menu = await apiReq("/api/restaurants/R001/menu", { token: acct.token });
  assert(menu.status === 200, `menu status ${menu.status}`);
  assert(menu.body.restaurant.id === "R001" && menu.body.restaurant.name === "Chaat Hub 1", "restaurant header");
  assert(menu.body.restaurant.is_open === true, "is_open true");
  assert(menu.body.dishes.length > 0, "menu nonempty");
  for (const d of menu.body.dishes) {
    const ds = dById.get(d.id);
    assert(ds && ds.restaurant_id === "R001", `menu dish ${d.id} belongs to R001`);
    assert(dietAllows("veg", ds), `veg user got non-veg dish ${d.id}`);
    assert(d.price_inr === ds.price && d.prep_time_min === ds.prep_minutes, `menu dish fields match dataset ${d.id}`);
    assert(d.eta_min >= d.prep_time_min, "menu eta >= prep");
  }
  const ids = new Set(menu.body.dishes.map((d) => d.id));
  assert(ids.has("D0001") && !ids.has("D0002"), "veg menu has D0001 and not D0002");
  const unknown = await apiReq("/api/restaurants/R999/menu", { token: acct.token });
  assert(unknown.status === 404 && unknown.body?.error?.code === "NOT_FOUND", "unknown restaurant 404");
  return { menuDishes: menu.body.dishes.length, restaurant: menu.body.restaurant };
});

await run.test("cart add/change/remove/clear totals; invalid quantities and unknown ids rejected", async () => {
  const acct = await setupAccount({ diet: "veg", city, allergens: [] }, "p2-cart");
  let res = await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0001", quantity: 2 } });
  assert(res.status === 200 && res.body.items.length === 1 && res.body.items[0].quantity === 2, "add D0001 x2");
  assert(res.body.total_inr === 686 && res.body.subtotal_inr === 686 && res.body.items[0].line_total_inr === 686, "line/total 686");
  res = await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0005", quantity: 1 } });
  assert(res.status === 200 && res.body.items.length === 2 && res.body.total_inr === 972, `add D0005 total 972 got ${res.body.total_inr}`);
  res = await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0001", quantity: 3, mode: "set" } });
  const d1 = res.body.items.find((i) => i.dish_id === "D0001");
  assert(res.status === 200 && d1.quantity === 3 && d1.line_total_inr === 1029 && res.body.total_inr === 1315, "set qty 3 total 1315");
  res = await apiReq("/api/cart/items/D0005", { method: "DELETE", token: acct.token });
  assert(res.status === 200 && res.body.items.length === 1 && res.body.total_inr === 1029, "remove D0005 total 1029");
  const fetched = await apiReq("/api/cart", { token: acct.token });
  assert(fetched.status === 200 && fetched.body.total_inr === 1029 && fetched.body.items.length === 1, "GET cart matches");
  res = await apiReq("/api/cart", { method: "DELETE", token: acct.token });
  assert(res.status === 200 && res.body.items.length === 0 && res.body.total_inr === 0 && res.body.restaurant === null, "clear cart empty");

  const invalid = [
    [{ dish_id: "D0001", quantity: -1 }, 400],
    [{ dish_id: "D0001", quantity: 21 }, 400],
    [{ dish_id: "D0001", quantity: 1.5 }, 400],
    [{ dish_id: "D0001", quantity: "two" }, 400],
    [{ dish_id: "D0001", quantity: 0 }, 400],
    [{ dish_id: "D0001", quantity: 0, mode: "add" }, 400],
    [{ dish_id: "D9999", quantity: 1 }, 404],
    [{ dish_id: "D0301", quantity: 1 }, 409],
  ];
  const invalidStatuses = [];
  for (const [body, expected] of invalid) {
    const r = await apiReq("/api/cart/items", { method: "POST", token: acct.token, body });
    assert(r.status === expected, `invalid cart body ${JSON.stringify(body)} expected ${expected}, got ${r.status} ${r.text}`);
    invalidStatuses.push(r.status);
  }
  const stillEmpty = await apiReq("/api/cart", { token: acct.token });
  assert(stillEmpty.body.items.length === 0, "invalid attempts left cart empty");
  return { invalidStatuses, cleared: fetched.body.items.length };
});

await run.test("second restaurant rejected clearly without silent mix/loss; replace_cart switches cleanly", async () => {
  const acct = await setupAccount({ diet: "veg", city, allergens: [] }, "p2-switch");
  let res = await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0001", quantity: 1 } });
  assert(res.status === 200, "add R001 item");
  const mismatch = await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0151", quantity: 1 } });
  assert(mismatch.status === 409 && mismatch.body?.error?.code === "CART_RESTAURANT_MISMATCH", `expected 409 CART_RESTAURANT_MISMATCH, got ${mismatch.status} ${mismatch.text}`);
  assert(/replace/i.test(mismatch.body.error.hint ?? ""), "mismatch error hint explains replace_cart");
  res = await apiReq("/api/cart", { token: acct.token });
  assert(res.body.items.length === 1 && res.body.items[0].dish_id === "D0001" && res.body.total_inr === 343, "original cart intact after mismatch");
  res = await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0151", quantity: 1, replace_cart: true } });
  assert(res.status === 200 && res.body.items.length === 1 && res.body.items[0].dish_id === "D0151", "replace_cart swaps cart");
  assert(res.body.restaurant.id === "R007" && res.body.total_inr === 148, "new restaurant/total");
  return { mismatchStatus: mismatch.status, hint: mismatch.body.error.hint, afterReplace: res.body.items.map((i) => i.dish_id) };
});

await run.test("closed restaurant D0301 cannot be added", async () => {
  const acct = await setupAccount({ diet: "veg", city, allergens: [] }, "p2-closed");
  const addClosed = await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0301", quantity: 1 } });
  assert(addClosed.status === 409 && addClosed.body?.error?.code === "RESTAURANT_CLOSED", `closed dish add expected 409 RESTAURANT_CLOSED, got ${addClosed.status} ${addClosed.text}`);
  const cart0 = await apiReq("/api/cart", { token: acct.token });
  assert(cart0.body.items.length === 0, "closed restaurant add did not modify cart");
  return { d0301: addClosed.body.error.code };
});

if (IS_LOCAL) await run.test("closing restaurant after preview makes place fail", async () => {
  const acct = await setupAccount({ diet: "veg", city, allergens: [] }, "p2-closed");
  const add = await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0001", quantity: 1 } });
  assert(add.status === 200, "add R001 for close-after-preview");
  const prev = await apiReq("/api/orders/preview", { method: "POST", token: acct.token, body: {} });
  assert(prev.status === 200 && prev.body.confirmation_id, "preview before closing");
  const before = await apiReq("/api/orders", { token: acct.token });
  let place;
  try {
    await dbQuery("update restaurants set is_open = false where id = 'R001'");
    place = await apiReq("/api/orders", { method: "POST", token: acct.token, body: { confirmation_id: prev.body.confirmation_id } });
  } finally {
    await dbQuery("update restaurants set is_open = true where id = 'R001'");
  }
  assert(place.status === 409 && place.body?.error?.code === "RESTAURANT_CLOSED", `place closed expected 409 RESTAURANT_CLOSED, got ${place.status} ${place.text}`);
  const after = await apiReq("/api/orders", { token: acct.token });
  assert(after.body.orders.length === before.body.orders.length, "no order created for closed restaurant");
  return { closedAfterPreview: place.body.error.code };
});
else run.skip("closing restaurant after preview makes place fail", "requires DB update to close R001; DB access not allowed for live URLs");

await run.test("order lifecycle PLACED→ACCEPTED→PREPARING→OUT_FOR_DELIVERY→DELIVERED, survives API restart, late cancel refused", async () => {
  const acct = await setupAccount({ diet: "veg", city, allergens: [] }, "p2-life");
  await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0001", quantity: 1 } });
  const prev = await apiReq("/api/orders/preview", { method: "POST", token: acct.token, body: {} });
  assert(prev.status === 200, `preview failed ${prev.status} ${prev.text}`);
  const placed = await apiReq("/api/orders", { method: "POST", token: acct.token, body: { confirmation_id: prev.body.confirmation_id } });
  assert(placed.status === 201 && placed.body.order_id && placed.body.status === "PLACED", `place failed ${placed.status} ${placed.text}`);
  const orderId = placed.body.order_id;
  const local = IS_LOCAL;
  let restarted = false;
  let restartStatusBefore = null;
  let lateCancelStatus = null;
  const seen = new Set(["PLACED"]);
  const deadline = Date.now() + 260000;
  let last = placed.body;
  while (Date.now() < deadline) {
    await sleep(2500);
    const tr = await apiReq(`/api/orders/${orderId}`, { token: acct.token });
    if (tr.status === 0) {
      // API still restarting
      await sleep(1500);
      continue;
    }
    assert(tr.status === 200, `track failed ${tr.status} ${tr.text}`);
    last = tr.body;
    seen.add(last.status);
    if (!restarted && local && (last.status === "ACCEPTED" || Date.now() > Date.now() - 1)) {
      if (last.status === "ACCEPTED" || seen.size >= 2) {
        restartStatusBefore = last.status;
        execFileSync("docker", ["restart", resolveApiContainer()], { stdio: "ignore" });
        restarted = true;
        for (let i = 0; i < 30; i++) {
          await sleep(1000);
          const h = await apiReq("/healthz");
          if (h.status === 200 && h.body?.ok) break;
        }
        continue;
      }
    }
    if (last.status === "PREPARING" && lateCancelStatus === null) {
      const c = await apiReq(`/api/orders/${orderId}/cancel`, { method: "POST", token: acct.token, body: {} });
      lateCancelStatus = c.status;
      assert(c.status === 409 && c.body?.error?.code === "CANCEL_NOT_ALLOWED", `cancel during PREPARING expected 409 CANCEL_NOT_ALLOWED, got ${c.status} ${c.text}`);
    }
    if (last.status === "DELIVERED") break;
  }
  assert(last.status === "DELIVERED", `order did not reach DELIVERED in time; seen ${[...seen].join(",")} last=${last.status}`);
  assert(restarted || !local, "API restart was exercised during lifecycle");
  const history = last.status_history.map((h) => h.status);
  const expected = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
  assert(JSON.stringify(history) === JSON.stringify(expected), `expected all 5 statuses in order, got ${JSON.stringify(history)}`);
  let prevTime = 0;
  for (const h of last.status_history) {
    assert(typeof h.at === "string" && !Number.isNaN(Date.parse(h.at)), `history entry ${h.status} has timestamp`);
    const t = Date.parse(h.at);
    assert(t >= prevTime, `timestamps monotonic for ${h.status}`);
    prevTime = t;
  }
  if (IS_LOCAL) {
    const [row] = await dbQuery("select status, placed_at, accepted_at, preparing_at, out_for_delivery_at, delivered_at, cancelled_at from orders where id = $1", [orderId]);
    assert(row.status === "DELIVERED", "DB status DELIVERED");
    for (const col of ["placed_at", "accepted_at", "preparing_at", "out_for_delivery_at", "delivered_at"]) {
      assert(row[col] != null, `DB ${col} set`);
    }
    assert(row.cancelled_at == null, "DB cancelled_at null");
    assert(Date.parse(row.placed_at) <= Date.parse(row.accepted_at) && Date.parse(row.accepted_at) <= Date.parse(row.preparing_at) && Date.parse(row.preparing_at) <= Date.parse(row.out_for_delivery_at) && Date.parse(row.out_for_delivery_at) <= Date.parse(row.delivered_at), "DB timestamps ordered");
  }
  return { orderId, restarted, restartStatusBefore, lateCancelStatus, history: last.status_history, dbChecked: IS_LOCAL };
});
if (!IS_LOCAL) {
  run.skip("order lifecycle survives API restart", "requires docker restart of local API");
  run.skip("order lifecycle DB timestamps", "DB access not allowed for live URLs");
}

await run.test("cancel works early, cancelled order stops advancing", async () => {
  const acct = await setupAccount({ diet: "veg", city, allergens: [] }, "p2-cancel");
  await apiReq("/api/cart/items", { method: "POST", token: acct.token, body: { dish_id: "D0001", quantity: 1 } });
  const prev = await apiReq("/api/orders/preview", { method: "POST", token: acct.token, body: {} });
  const placed = await apiReq("/api/orders", { method: "POST", token: acct.token, body: { confirmation_id: prev.body.confirmation_id } });
  assert(placed.status === 201, "placed");
  const orderId = placed.body.order_id;
  const cancel = await apiReq(`/api/orders/${orderId}/cancel`, { method: "POST", token: acct.token, body: { reason: "changed mind" } });
  const cancelEntry = cancel.body?.status_history?.find((h) => h.status === "CANCELLED");
  assert(cancel.status === 200 && cancel.body.status === "CANCELLED" && cancelEntry?.at, `cancel early failed: ${cancel.status} ${cancel.text}`);
  assert(cancel.body.cancellable === false, "cancelled order not cancellable");
  const again = await apiReq(`/api/orders/${orderId}/cancel`, { method: "POST", token: acct.token, body: {} });
  assert(again.status === 200 && again.body.status === "CANCELLED", "cancel idempotent");
  if (IS_LOCAL) {
    const [row] = await dbQuery("select status, next_transition_at, cancelled_at, accepted_at, preparing_at from orders where id = $1", [orderId]);
    assert(row.status === "CANCELLED" && row.next_transition_at == null && row.cancelled_at != null, "cancelled DB row terminal");
  }
  await sleep(5000);
  const tr = await apiReq(`/api/orders/${orderId}`, { token: acct.token });
  const trCancel = tr.body?.status_history?.find((h) => h.status === "CANCELLED");
  assert(tr.status === 200 && tr.body.status === "CANCELLED" && trCancel?.at === cancelEntry.at, "cancelled order unchanged over time");
  if (IS_LOCAL) {
    const [row2] = await dbQuery("select status, accepted_at, preparing_at, out_for_delivery_at, delivered_at from orders where id = $1", [orderId]);
    assert(row2.status === "CANCELLED" && row2.accepted_at == null && row2.preparing_at == null && row2.out_for_delivery_at == null && row2.delivered_at == null, "cancelled order never advanced");
  }
  return { orderId, cancelledAt: cancelEntry.at, afterWait: tr.body.status, dbChecked: IS_LOCAL };
});
if (!IS_LOCAL) run.skip("cancelled order DB terminal state", "DB access not allowed for live URLs");

const ok = run.finish();
await closePool();
process.exit(ok ? 0 : 1);
