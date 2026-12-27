import {
  TestRun, apiReq, setupAccount, updateProfile, dbQuery, assert, closePool, sleep, IS_LOCAL,
} from "./lib.mjs";
import { withMcp, connectMcp, mcpStructured } from "./mcp-lib.mjs";

const run = new TestRun("phase3");

const veg = (tag) => setupAccount({ diet: "veg", city: "Bengaluru", allergens: [], budget: 500 }, tag);

async function orderIds(token) {
  const res = await apiReq("/api/orders", { token });
  assert(res.status === 200, `list orders failed ${res.status}`);
  return (res.body.orders ?? []).map((o) => o.order_id);
}

async function restAdd(token, dish_id, quantity = 1, extra = {}) {
  const r = await apiReq("/api/cart/items", { method: "POST", token, body: { dish_id, quantity, ...extra } });
  return r;
}
async function restPreview(token, body = {}) {
  return apiReq("/api/orders/preview", { method: "POST", token, body });
}
async function restPlace(token, body) {
  return apiReq("/api/orders", { method: "POST", token, body });
}

async function mcpCall(token, name, args) {
  try {
    return await withMcp(token, (c) => c.call(name, args));
  } catch (err) {
    return { thrown: err?.message ?? String(err) };
  }
}
function mcpOut(res) {
  if (res?.thrown) return { error: { code: "THROWN", message: res.thrown } };
  return mcpStructured(res) ?? { error: { code: "NO_BODY", message: "empty" } };
}
function mcpIsError(res) {
  return !!res?.thrown || res?.isError === true;
}

async function mcpAdd(token, dish_id, quantity = 1, extra = {}) {
  const res = await mcpCall(token, "add_to_cart", { dish_id, quantity, ...extra });
  assert(!mcpIsError(res), `mcp add_to_cart failed: ${JSON.stringify(res).slice(0, 500)}`);
  return mcpOut(res);
}
async function mcpPreview(token, args = {}) {
  const res = await mcpCall(token, "preview_order", args);
  if (mcpIsError(res)) {
    const body = mcpOut(res);
    const e = new Error(body?.error?.message ?? "mcp preview failed");
    e.mcp = { res, body };
    throw e;
  }
  return mcpOut(res);
}

for (const transport of ["REST", "MCP"]) {
  const T = (name) => `[${transport}] ${name}`;

  await run.test(T("no confirmation id rejected, no order"), async () => {
    const a = await veg(`p3-noid-${transport}`);
    if (transport === "REST") {
      await restAdd(a.token, "D0001", 1);
      const r = await restPlace(a.token, {});
      assert(r.status === 400 && r.body?.error?.code === "VALIDATION_ERROR", `expected 400 VALIDATION_ERROR, got ${r.status} ${r.text}`);
      assert((await orderIds(a.token)).length === 0, "no order created");
      return { status: r.status, body: r.body };
    }
    await mcpAdd(a.token, "D0001", 1);
    const res = await mcpCall(a.token, "place_order", {});
    assert(mcpIsError(res), "mcp missing confirmation_id must error");
    assert((await orderIds(a.token)).length === 0, "no order created via mcp");
    return { error: mcpOut(res) };
  });

  await run.test(T("made-up confirmation id rejected, no order"), async () => {
    const a = await veg(`p3-fake-${transport}`);
    if (transport === "REST") {
      await restAdd(a.token, "D0001", 1);
      const r = await restPlace(a.token, { confirmation_id: `cnf_${"0".repeat(32)}` });
      assert(r.status === 422 && r.body?.error?.code === "CONFIRMATION_INVALID", `expected 422 CONFIRMATION_INVALID, got ${r.status} ${r.text}`);
      assert((await orderIds(a.token)).length === 0, "no order");
      return { status: r.status, code: r.body.error.code };
    }
    await mcpAdd(a.token, "D0001", 1);
    const res = await mcpCall(a.token, "place_order", { confirmation_id: `cnf_${"0".repeat(32)}` });
    assert(mcpIsError(res) && mcpOut(res)?.error?.code === "CONFIRMATION_INVALID", `expected CONFIRMATION_INVALID, got ${JSON.stringify(res).slice(0, 400)}`);
    assert((await orderIds(a.token)).length === 0, "no order");
    return { error: mcpOut(res) };
  });

  await run.test(T("another user's confirmation id rejected, no order"), async () => {
    const a = await veg(`p3-ownA-${transport}`);
    const b = await veg(`p3-ownB-${transport}`);
    let cid;
    if (transport === "REST") {
      await restAdd(a.token, "D0001", 1);
      cid = (await restPreview(a.token)).body.confirmation_id;
      await restAdd(b.token, "D0001", 1);
      const r = await restPlace(b.token, { confirmation_id: cid });
      assert(r.status === 422 && r.body?.error?.code === "CONFIRMATION_INVALID", `expected 422 CONFIRMATION_INVALID, got ${r.status} ${r.text}`);
      assert((await orderIds(b.token)).length === 0, "B has no order");
      assert((await orderIds(a.token)).length === 0, "A order not created by B attempt");
      return { status: r.status, code: r.body.error.code };
    }
    await mcpAdd(a.token, "D0001", 1);
    cid = (await mcpPreview(a.token)).confirmation_id;
    await mcpAdd(b.token, "D0001", 1);
    const res = await mcpCall(b.token, "place_order", { confirmation_id: cid });
    assert(mcpIsError(res) && mcpOut(res)?.error?.code === "CONFIRMATION_INVALID", `expected CONFIRMATION_INVALID, got ${JSON.stringify(res).slice(0, 400)}`);
    assert((await orderIds(b.token)).length === 0 && (await orderIds(a.token)).length === 0, "no orders created");
    return { error: mcpOut(res) };
  });

  if (IS_LOCAL) await run.test(T("expired confirmation id rejected, no order"), async () => {
    const a = await veg(`p3-exp-${transport}`);
    let cid;
    if (transport === "REST") {
      await restAdd(a.token, "D0001", 1);
      cid = (await restPreview(a.token)).body.confirmation_id;
    } else {
      await mcpAdd(a.token, "D0001", 1);
      cid = (await mcpPreview(a.token)).confirmation_id;
    }
    await dbQuery("update order_confirmations set expires_at = now() - interval '2 minutes' where id = $1", [cid]);
    if (transport === "REST") {
      const r = await restPlace(a.token, { confirmation_id: cid });
      assert(r.status === 422 && r.body?.error?.code === "CONFIRMATION_EXPIRED", `expected 422 CONFIRMATION_EXPIRED, got ${r.status} ${r.text}`);
      assert((await orderIds(a.token)).length === 0, "no order");
      return { status: r.status, code: r.body.error.code };
    }
    const res = await mcpCall(a.token, "place_order", { confirmation_id: cid });
    assert(mcpIsError(res) && mcpOut(res)?.error?.code === "CONFIRMATION_EXPIRED", `expected CONFIRMATION_EXPIRED, got ${JSON.stringify(res).slice(0, 400)}`);
    assert((await orderIds(a.token)).length === 0, "no order");
    return { error: mcpOut(res) };
  });
  else run.skip(T("expired confirmation id rejected, no order"), "requires setting expires_at in DB; DB access not allowed for live URLs");

  await run.test(T("confirmation id from before cart changed rejected, no order"), async () => {
    const a = await veg(`p3-stale-${transport}`);
    let cid;
    if (transport === "REST") {
      await restAdd(a.token, "D0001", 1);
      cid = (await restPreview(a.token)).body.confirmation_id;
      await restAdd(a.token, "D0005", 1);
      const r = await restPlace(a.token, { confirmation_id: cid });
      assert(r.status === 409 && r.body?.error?.code === "CONFIRMATION_STALE", `expected 409 CONFIRMATION_STALE, got ${r.status} ${r.text}`);
      assert((await orderIds(a.token)).length === 0, "no order");
      return { status: r.status, code: r.body.error.code };
    }
    await mcpAdd(a.token, "D0001", 1);
    cid = (await mcpPreview(a.token)).confirmation_id;
    await mcpAdd(a.token, "D0001", 1);
    const res = await mcpCall(a.token, "place_order", { confirmation_id: cid });
    assert(mcpIsError(res) && mcpOut(res)?.error?.code === "CONFIRMATION_STALE", `expected CONFIRMATION_STALE, got ${JSON.stringify(res).slice(0, 400)}`);
    assert((await orderIds(a.token)).length === 0, "no order");
    return { error: mcpOut(res) };
  });

  await run.test(T("empty cart: preview rejected and old confirmation stale, no order"), async () => {
    const a = await veg(`p3-empty-${transport}`);
    if (transport === "REST") {
      const p0 = await restPreview(a.token);
      assert(p0.status === 409 && p0.body?.error?.code === "CART_EMPTY", `empty preview expected 409 CART_EMPTY, got ${p0.status} ${p0.text}`);
      await restAdd(a.token, "D0001", 1);
      const cid = (await restPreview(a.token)).body.confirmation_id;
      await apiReq("/api/cart", { method: "DELETE", token: a.token });
      const p = await restPlace(a.token, { confirmation_id: cid });
      assert(p.status === 409 && p.body?.error?.code === "CONFIRMATION_STALE", `place after clear expected 409 CONFIRMATION_STALE, got ${p.status} ${p.text}`);
      assert((await orderIds(a.token)).length === 0, "no order");
      return { emptyPreview: p0.body.error.code, placeAfterClear: p.body.error.code };
    }
    const p0 = await mcpCall(a.token, "preview_order", {});
    assert(mcpIsError(p0) && mcpOut(p0)?.error?.code === "CART_EMPTY", `empty preview expected CART_EMPTY, got ${JSON.stringify(p0).slice(0, 400)}`);
    await mcpAdd(a.token, "D0001", 1);
    const cid = (await mcpPreview(a.token)).confirmation_id;
    const del = await mcpCall(a.token, "add_to_cart", { dish_id: "D0001", quantity: 0, mode: "set" });
    assert(!mcpIsError(del), "remove via set 0 for stale test");
    const p = await mcpCall(a.token, "place_order", { confirmation_id: cid });
    assert(mcpIsError(p) && mcpOut(p)?.error?.code === "CONFIRMATION_STALE", `place after clear expected CONFIRMATION_STALE, got ${JSON.stringify(p).slice(0, 400)}`);
    assert((await orderIds(a.token)).length === 0, "no order");
    return { emptyPreview: mcpOut(p0).error.code, placeAfterClear: mcpOut(p).error.code };
  });

  await run.test(T("matching allergen added to profile after preview blocks place, no order"), async () => {
    const a = await veg(`p3-allergen-${transport}`);
    let cid;
    if (transport === "REST") {
      const add = await restAdd(a.token, "D0010", 1);
      assert(add.status === 200, "add D0010 (peanut) before allergy");
      cid = (await restPreview(a.token)).body.confirmation_id;
    } else {
      await mcpAdd(a.token, "D0010", 1);
      cid = (await mcpPreview(a.token)).confirmation_id;
    }
    const upd = await updateProfile(a.token, { address_line: "12 Test Street", city: "Bengaluru", diet: "veg", allergens: ["peanut"], default_budget_inr: 500 });
    assert(upd.status === 200, "profile allergen update");
    if (transport === "REST") {
      const r = await restPlace(a.token, { confirmation_id: cid });
      assert(r.status === 422 && r.body?.error?.code === "ALLERGEN_CONFLICT", `expected 422 ALLERGEN_CONFLICT, got ${r.status} ${r.text}`);
      assert((await orderIds(a.token)).length === 0, "no order");
      return { status: r.status, code: r.body.error.code };
    }
    const res = await mcpCall(a.token, "place_order", { confirmation_id: cid });
    assert(mcpIsError(res) && mcpOut(res)?.error?.code === "ALLERGEN_CONFLICT", `expected ALLERGEN_CONFLICT, got ${JSON.stringify(res).slice(0, 400)}`);
    assert((await orderIds(a.token)).length === 0, "no order");
    return { error: mcpOut(res) };
  });

  await run.test(T("6xD0001 (Rs 2058): normal confirmation requires second confirmation, reconfirm places one"), async () => {
    const a = await veg(`p3-high-${transport}`);
    let cid;
    if (transport === "REST") {
      await restAdd(a.token, "D0001", 6);
      const prev = await restPreview(a.token);
      assert(prev.status === 200 && prev.body.total_inr === 2058 && prev.body.requires_reconfirm === true, `preview expected total 2058 requires_reconfirm true, got ${prev.status} ${prev.text}`);
      assert(prev.body.reconfirm_reasons?.includes("HIGH_VALUE"), "HIGH_VALUE reason");
      cid = prev.body.confirmation_id;
      const no = await restPlace(a.token, { confirmation_id: cid });
      assert(no.status === 409 && no.body?.error?.code === "RECONFIRM_REQUIRED", `expected 409 RECONFIRM_REQUIRED, got ${no.status} ${no.text}`);
      assert((await orderIds(a.token)).length === 0, "no order after normal confirmation");
      const noFalse = await restPlace(a.token, { confirmation_id: cid, reconfirm: false });
      assert(noFalse.status === 409 && noFalse.body?.error?.code === "RECONFIRM_REQUIRED", "reconfirm:false still refused");
      assert((await orderIds(a.token)).length === 0, "still no order");
      const yes = await restPlace(a.token, { confirmation_id: cid, reconfirm: true });
      assert(yes.status === 201 && yes.body.order_id && yes.body.total_inr === 2058, `reconfirm place expected 201, got ${yes.status} ${yes.text}`);
      const ids = await orderIds(a.token);
      assert(ids.length === 1, "exactly one order after reconfirm");
      return { preview: { total: prev.body.total_inr, reasons: prev.body.reconfirm_reasons }, noReconfirm: no.status, withReconfirm: yes.status, orders: ids.length };
    }
    await mcpAdd(a.token, "D0001", 6);
    const prev = await mcpPreview(a.token);
    assert(prev.total_inr === 2058 && prev.requires_reconfirm === true && prev.reconfirm_reasons?.includes("HIGH_VALUE"), `preview expected 2058 requires_reconfirm, got ${JSON.stringify(prev).slice(0, 400)}`);
    cid = prev.confirmation_id;
    const no = await mcpCall(a.token, "place_order", { confirmation_id: cid });
    assert(mcpIsError(no) && mcpOut(no)?.error?.code === "RECONFIRM_REQUIRED", `expected RECONFIRM_REQUIRED, got ${JSON.stringify(no).slice(0, 400)}`);
    assert((await orderIds(a.token)).length === 0, "no order");
    const yes = await mcpCall(a.token, "place_order", { confirmation_id: cid, reconfirm: true });
    assert(!mcpIsError(yes), `reconfirm via mcp failed: ${JSON.stringify(yes).slice(0, 400)}`);
    const out = mcpOut(yes);
    assert(out.order_id && out.total_inr === 2058, "order placed with reconfirm");
    assert((await orderIds(a.token)).length === 1, "exactly one order");
    return { preview: { total: prev.total_inr, reasons: prev.reconfirm_reasons }, noReconfirm: mcpOut(no), withReconfirm: { order_id: out.order_id, status: out.status } };
  });

  await run.test(T("over Rs 2000 with several dishes added in small steps requires second confirmation"), async () => {
    const a = await veg(`p3-multi-${transport}`);
    if (transport === "REST") {
      for (let i = 0; i < 3; i++) {
        const r = await restAdd(a.token, "D0001", 1);
        assert(r.status === 200, `step add D0001 ${i} failed ${r.status}`);
      }
      for (let i = 0; i < 3; i++) {
        const r = await restAdd(a.token, "D0003", 1);
        assert(r.status === 200, `step add D0003 ${i} failed ${r.status}`);
      }
      const cart = await apiReq("/api/cart", { token: a.token });
      assert(cart.body.total_inr === 2058 && cart.body.items.length === 2, `expected 2058 across 2 dishes got ${cart.body.total_inr}`);
      const prev = await restPreview(a.token);
      assert(prev.status === 200 && prev.body.requires_reconfirm === true && prev.body.total_inr === 2058, "preview requires reconfirm");
      const no = await restPlace(a.token, { confirmation_id: prev.body.confirmation_id });
      assert(no.status === 409 && no.body?.error?.code === "RECONFIRM_REQUIRED", "normal confirm refused");
      const yes = await restPlace(a.token, { confirmation_id: prev.body.confirmation_id, reconfirm: true });
      assert(yes.status === 201 && yes.body.total_inr === 2058 && yes.body.items.length === 2, `reconfirm place failed ${yes.status} ${yes.text}`);
      assert((await orderIds(a.token)).length === 1, "one order");
      return { total: yes.body.total_inr, items: yes.body.items.map((i) => `${i.dish_id}x${i.quantity}`), statuses: [no.status, yes.status] };
    }
    for (let i = 0; i < 3; i++) await mcpAdd(a.token, "D0001", 1);
    for (let i = 0; i < 3; i++) await mcpAdd(a.token, "D0003", 1);
    const cart = mcpOut(await mcpCall(a.token, "view_cart", {}));
    assert(cart.total_inr === 2058 && cart.items.length === 2, `mcp cart expected 2058 across 2 dishes got ${cart.total_inr}`);
    const prev = await mcpPreview(a.token);
    assert(prev.requires_reconfirm === true && prev.total_inr === 2058, "mcp preview requires reconfirm");
    const no = await mcpCall(a.token, "place_order", { confirmation_id: prev.confirmation_id });
    assert(mcpIsError(no) && mcpOut(no)?.error?.code === "RECONFIRM_REQUIRED", `expected RECONFIRM_REQUIRED, got ${JSON.stringify(no).slice(0, 400)}`);
    const yes = await mcpCall(a.token, "place_order", { confirmation_id: prev.confirmation_id, reconfirm: true });
    assert(!mcpIsError(yes), `mcp reconfirm failed ${JSON.stringify(yes).slice(0, 400)}`);
    const out = mcpOut(yes);
    assert(out.total_inr === 2058 && out.items?.length === 2, "mcp multi-dish order created");
    assert((await orderIds(a.token)).length === 1, "one order");
    return { total: out.total_inr, statuses: [mcpOut(no).error.code, out.status] };
  });

  await run.test(T("valid preview then place creates exactly one order; replay same id creates none"), async () => {
    const a = await veg(`p3-valid-${transport}`);
    let cid;
    if (transport === "REST") {
      await restAdd(a.token, "D0001", 1);
      cid = (await restPreview(a.token)).body.confirmation_id;
      const first = await restPlace(a.token, { confirmation_id: cid });
      assert(first.status === 201 && first.body.order_id && first.body.status === "PLACED" && first.body.total_inr === 343, `place failed ${first.status} ${first.text}`);
      const replay = await restPlace(a.token, { confirmation_id: cid });
      assert(replay.status === 200 && replay.body.order_id === first.body.order_id, `replay expected 200 same order, got ${replay.status} ${replay.text}`);
      const ids = await orderIds(a.token);
      assert(ids.length === 1 && ids[0] === first.body.order_id, "exactly one order after replay");
      let dbCount = "not tested (live)";
      if (IS_LOCAL) {
        const rows = await dbQuery("select count(*)::int as n from orders where user_id = $1", [a.userId]);
        assert(rows[0].n === 1, "DB one order");
        dbCount = rows[0].n;
      }
      const cart = await apiReq("/api/cart", { token: a.token });
      assert(cart.body.items.length === 0 && cart.body.restaurant === null, "cart emptied after placing");
      return { first: first.status, replay: replay.status, orderId: first.body.order_id, dbCount };
    }
    await mcpAdd(a.token, "D0001", 1);
    cid = (await mcpPreview(a.token)).confirmation_id;
    const first = await mcpCall(a.token, "place_order", { confirmation_id: cid });
    assert(!mcpIsError(first), `mcp place failed ${JSON.stringify(first).slice(0, 400)}`);
    const out = mcpOut(first);
    assert(out.order_id && out.status === "PLACED" && out.total_inr === 343, "order fields");
    const replay = await mcpCall(a.token, "place_order", { confirmation_id: cid });
    assert(!mcpIsError(replay), `mcp replay failed ${JSON.stringify(replay).slice(0, 400)}`);
    const out2 = mcpOut(replay);
    assert(out2.order_id === out.order_id, "replay same order_id");
    const ids = await orderIds(a.token);
    assert(ids.length === 1 && ids[0] === out.order_id, "exactly one order after replay");
    let dbCount = "not tested (live)";
    if (IS_LOCAL) {
      const rows = await dbQuery("select count(*)::int as n from orders where user_id = $1", [a.userId]);
      assert(rows[0].n === 1, "DB one order");
      dbCount = rows[0].n;
    }
    const cart = await apiReq("/api/cart", { token: a.token });
    assert(cart.body.items.length === 0, "cart emptied after mcp place");
    return { orderId: out.order_id, replaySame: true, dbCount };
  });
}

await run.test("[REST] two simultaneous place calls with same confirmation never create second order", async () => {
  const a = await veg("p3-race-rest");
  await restAdd(a.token, "D0001", 1);
  const cid = (await restPreview(a.token)).body.confirmation_id;
  const [r1, r2] = await Promise.all([
    restPlace(a.token, { confirmation_id: cid }),
    restPlace(a.token, { confirmation_id: cid }),
  ]);
  assert([200, 201].includes(r1.status) && [200, 201].includes(r2.status), `concurrent statuses ${r1.status}/${r2.status}: ${r1.text.slice(0, 120)} | ${r2.text.slice(0, 120)}`);
  assert(r1.body.order_id && r1.body.order_id === r2.body.order_id, "both return same order_id");
  const ids = await orderIds(a.token);
  assert(ids.length === 1 && ids[0] === r1.body.order_id, "exactly one order");
  let dbCount = "not tested (live)";
  if (IS_LOCAL) {
    const rows = await dbQuery("select count(*)::int as n from orders where user_id = $1", [a.userId]);
    assert(rows[0].n === 1, "DB one order after race");
    dbCount = rows[0].n;
  }
  return { statuses: [r1.status, r2.status].sort(), orderId: r1.body.order_id, dbCount };
});

await run.test("[MCP] two simultaneous place calls with same confirmation never create second order", async () => {
  const a = await veg("p3-race-mcp");
  await mcpAdd(a.token, "D0001", 1);
  const cid = (await mcpPreview(a.token)).confirmation_id;
  let conn1, conn2;
  try {
    [conn1, conn2] = await Promise.all([connectMcp(a.token), connectMcp(a.token)]);
    const [r1, r2] = await Promise.all([
      conn1.call("place_order", { confirmation_id: cid }).catch((e) => ({ thrown: e.message })),
      conn2.call("place_order", { confirmation_id: cid }).catch((e) => ({ thrown: e.message })),
    ]);
    assert(!r1.thrown && !r2.thrown, `concurrent mcp failed: ${r1.thrown ?? ""} / ${r2.thrown ?? ""}`);
    assert(!r1.isError && !r2.isError, `concurrent mcp error: ${JSON.stringify(mcpOut(r1))} / ${JSON.stringify(mcpOut(r2))}`);
    const o1 = mcpOut(r1);
    const o2 = mcpOut(r2);
    assert(o1.order_id && o1.order_id === o2.order_id, `both return same order_id (${o1.order_id} vs ${o2.order_id})`);
    const ids = await orderIds(a.token);
    assert(ids.length === 1 && ids[0] === o1.order_id, "exactly one order");
    let dbCount = "not tested (live)";
    if (IS_LOCAL) {
      const rows = await dbQuery("select count(*)::int as n from orders where user_id = $1", [a.userId]);
      assert(rows[0].n === 1, "DB one order after mcp race");
      dbCount = rows[0].n;
    }
    return { orderId: o1.order_id, dbCount };
  } finally {
    await conn1?.close();
    await conn2?.close();
  }
});

const ok = run.finish();
await closePool();
process.exit(ok ? 0 : 1);
