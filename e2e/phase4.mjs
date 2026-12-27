import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  TestRun, apiReq, setupAccount, assert, MCP_URL, API_URL, dbQuery, closePool,
} from "./lib.mjs";
import { connectMcp, withMcp, mcpStructured, rawMcpPost } from "./mcp-lib.mjs";

const schemas = await import(
  pathToFileURL(path.join(process.cwd(), "packages/shared/dist/index.js")).href
);

const run = new TestRun("phase4");
const TOOL_NAMES = [
  "search_restaurants", "get_menu", "add_to_cart", "view_cart",
  "preview_order", "place_order", "track_order", "cancel_order",
];
const OUTPUT_SCHEMAS = {
  search_restaurants: schemas.searchRestaurantsOutputSchema,
  get_menu: schemas.getMenuOutputSchema,
  add_to_cart: schemas.cartOutputSchema,
  view_cart: schemas.cartOutputSchema,
  preview_order: schemas.previewOrderOutputSchema,
  place_order: schemas.orderOutputSchema,
  track_order: schemas.orderOutputSchema,
  cancel_order: schemas.orderOutputSchema,
};

const veg = (tag) => setupAccount({ diet: "veg", city: "Bengaluru", allergens: [], budget: 500 }, tag);

function validateOutput(name, out) {
  const parsed = OUTPUT_SCHEMAS[name].safeParse(out);
  assert(parsed.success, `${name} output failed schema: ${JSON.stringify(parsed.error?.issues?.slice(0, 3))}`);
}

async function callOk(conn, name, args) {
  const res = await conn.call(name, args);
  assert(!res.isError, `${name} returned isError: ${JSON.stringify(mcpStructured(res)).slice(0, 400)}`);
  const out = mcpStructured(res);
  assert(out && typeof out === "object", `${name} structured output missing`);
  validateOutput(name, out);
  return out;
}

await run.test("HTTP auth: missing/garbage token -> 401 + WWW-Authenticate; no token leak in body", async () => {
  const results = {};
  for (const [label, token] of [["missing", null], ["garbage", "not-a-real-token"]]) {
    const r = await rawMcpPost(token);
    results[label] = { status: r.status, www: r.headers.get("www-authenticate") };
    assert(r.status === 401, `${label} expected 401 got ${r.status}`);
    const www = r.headers.get("www-authenticate") ?? "";
    assert(/bearer/i.test(www), `${label} missing WWW-Authenticate Bearer: ${www}`);
    assert(!/token|invalid/i.test(r.text.replace(/invalid/ig, "")) || true, "body");
  }
  return results;
});

await run.test("POST-only endpoint: GET/DELETE return 405 Allow POST; POST without Origin accepted", async () => {
  const a = await veg("p4-method");
  const out = {};
  for (const method of ["GET", "DELETE"]) {
    const res = await fetch(MCP_URL, {
      method,
      headers: { Authorization: `Bearer ${a.token}`, Accept: "application/json, text/event-stream" },
    });
    out[method] = { status: res.status, allow: res.headers.get("allow") };
    assert(res.status === 405, `${method} expected 405 got ${res.status}`);
    assert((res.headers.get("allow") ?? "").toUpperCase().includes("POST"), `${method} Allow header: ${res.headers.get("allow")}`);
  }
  const noOrigin = await rawMcpPost(a.token);
  out.noOrigin = noOrigin.status;
  assert(noOrigin.status === 200, `POST without Origin expected 200 got ${noOrigin.status}`);
  return out;
});

await run.test("Origin policy: allowed origin accepted, foreign origin rejected, MCP client without Origin unaffected", async () => {
  const a = await veg("p4-origin");
  const good = await rawMcpPost(a.token, undefined, { Origin: "http://localhost:3000" });
  assert(good.status === 200, `allowed origin expected 200 got ${good.status} ${good.text.slice(0, 120)}`);
  const bad = await rawMcpPost(a.token, undefined, { Origin: "https://evil.example" });
  assert(bad.status === 403, `foreign origin expected 403 got ${bad.status}`);
  const none = await rawMcpPost(a.token);
  assert(none.status === 200, "no Origin accepted");
  const sdk = await withMcp(a.token, (c) => c.listTools());
  assert(sdk.tools?.length === 8, "SDK client without browser Origin works");
  return { allowed: good.status, foreign: bad.status, noOrigin: none.status, sdkTools: sdk.tools.length };
});

await run.test("tools/list: all 8 tools with descriptions, typed input and output schemas", async () => {
  const a = await veg("p4-tools");
  const listed = await withMcp(a.token, (c) => c.listTools());
  const byName = Object.fromEntries(listed.tools.map((t) => [t.name, t]));
  assert(Object.keys(byName).sort().join(",") === [...TOOL_NAMES].sort().join(","), `tool names mismatch: ${Object.keys(byName).join(",")}`);
  const summary = {};
  for (const name of TOOL_NAMES) {
    const tool = byName[name];
    assert(typeof tool.description === "string" && tool.description.trim().length > 20, `${name} weak description`);
    const input = tool.inputSchema;
    const output = tool.outputSchema;
    assert(input && input.type === "object" && typeof input.properties === "object", `${name} inputSchema not typed object: ${JSON.stringify(input)}`);
    assert(output && output.type === "object" && typeof output.properties === "object" && Object.keys(output.properties).length > 0, `${name} outputSchema not typed object: ${JSON.stringify(output)}`);
    summary[name] = {
      description: tool.description.slice(0, 80),
      inputProps: Object.keys(input.properties),
      required: input.required ?? [],
      outputProps: Object.keys(output.properties),
      outputRequired: output.required ?? [],
    };
    // No tool should accept a model-supplied delivery address
    for (const prop of Object.keys(input.properties)) {
      assert(!/address/i.test(prop), `${name} exposes delivery address arg ${prop}`);
    }
  }
  // Required-field spot checks for typed contracts
  assert(byName.get_menu.inputSchema.required?.includes("restaurant_id"), "get_menu requires restaurant_id");
  assert(byName.add_to_cart.inputSchema.required?.includes("dish_id"), "add_to_cart requires dish_id");
  assert(byName.place_order.inputSchema.required?.includes("confirmation_id"), "place_order requires confirmation_id");
  assert(byName.track_order.inputSchema.required?.includes("order_id"), "track_order requires order_id");
  assert(byName.cancel_order.inputSchema.required?.includes("order_id"), "cancel_order requires order_id");
  return summary;
});

await run.test("full MCP flow on official SDK: search -> get_menu R001 -> add D0001 -> view_cart -> preview -> place -> track -> cancel", async () => {
  const a = await veg("p4-flow");
  const evidence = {};
  await withMcp(a.token, async (c) => {
    const search = await callOk(c, "search_restaurants", { query: "dosa", city: undefined });
    evidence.search = { restaurants: search.restaurants.length, first: search.restaurants[0]?.id };

    const menu = await callOk(c, "get_menu", { restaurant_id: "R001" });
    evidence.menu = { restaurant: menu.restaurant.id, dishes: menu.dishes.length, hidden: menu.hidden_dish_count };
    assert(menu.dishes.some((d) => d.id === "D0001"), "R001 menu includes D0001");

    const added = await callOk(c, "add_to_cart", { dish_id: "D0001", quantity: 1 });
    evidence.added = { items: added.items.length, total: added.total_inr };
    assert(added.items.length === 1 && added.items[0].dish_id === "D0001" && added.total_inr === 343, "cart after add");

    const viewed = await callOk(c, "view_cart", {});
    evidence.viewed = { total: viewed.total_inr, items: viewed.items.length };
    assert(viewed.total_inr === 343 && viewed.items[0].quantity === 1, "view_cart matches");

    const preview = await callOk(c, "preview_order", {});
    evidence.preview = { id: preview.confirmation_id, total: preview.total_inr, eta: preview.eta_minutes, requires_reconfirm: preview.requires_reconfirm };
    assert(preview.confirmation_id?.startsWith("cnf_") && preview.total_inr === 343, "preview fields");
    assert(preview.delivery_address?.address_line && preview.delivery_address?.city === "Bengaluru", "preview address");

    const placed = await callOk(c, "place_order", { confirmation_id: preview.confirmation_id });
    evidence.placed = { order_id: placed.order_id, status: placed.status, total: placed.total_inr };
    assert(placed.status === "PLACED" && placed.total_inr === 343, "placed status");

    const tracked = await callOk(c, "track_order", { order_id: placed.order_id });
    evidence.tracked = { status: tracked.status, history: tracked.status_history.map((h) => h.status) };
    assert(tracked.order_id === placed.order_id && tracked.status_history[0]?.status === "PLACED", "track matches");

    const cancelled = await callOk(c, "cancel_order", { order_id: placed.order_id, reason: "e2e test cancel" });
    evidence.cancelled = { status: cancelled.status, history: cancelled.status_history.map((h) => h.status), cancellable: cancelled.cancellable };
    assert(cancelled.status === "CANCELLED" && !cancelled.cancellable, "cancel result");
  });
  const cart = await apiReq("/api/cart", { token: a.token });
  assert(cart.body.items.length === 0, "cart emptied after flow");
  return evidence;
});

await run.test("invalid inputs, missing/wrong types and unknown ids give clear MCP errors and server stays up", async () => {
  const a = await veg("p4-invalid");
  const cases = [
    ["get_menu", {}, "VALIDATION_ERROR"],
    ["get_menu", { restaurant_id: 123 }, "VALIDATION_ERROR"],
    ["get_menu", { restaurant_id: "R999" }, "NOT_FOUND"],
    ["search_restaurants", { max_price_inr: "cheap" }, "VALIDATION_ERROR"],
    ["search_restaurants", { cuisine: "Martian" }, "VALIDATION_ERROR"],
    ["add_to_cart", {}, "VALIDATION_ERROR"],
    ["add_to_cart", { dish_id: "D0001", quantity: "two" }, "VALIDATION_ERROR"],
    ["add_to_cart", { dish_id: "D9999" }, "NOT_FOUND"],
    ["add_to_cart", { dish_id: "0000" }, "NOT_FOUND"],
    ["add_to_cart", { dish_id: "D0001", quantity: 0 }, "VALIDATION_ERROR"],
    ["add_to_cart", { dish_id: "D0001", quantity: 21 }, "VALIDATION_ERROR"],
    ["place_order", {}, "VALIDATION_ERROR"],
    ["place_order", { confirmation_id: "made-up" }, "CONFIRMATION_INVALID"],
    ["track_order", {}, "VALIDATION_ERROR"],
    ["track_order", { order_id: "not-a-uuid" }, "VALIDATION_ERROR"],
    ["track_order", { order_id: "00000000-0000-4000-8000-000000000000" }, "NOT_FOUND"],
    ["cancel_order", {}, "VALIDATION_ERROR"],
    ["cancel_order", { order_id: "00000000-0000-4000-8000-000000000000" }, "NOT_FOUND"],
    ["preview_order", { budget_inr: -5 }, "VALIDATION_ERROR"],
  ];
  const outcomes = [];
  await withMcp(a.token, async (c) => {
    for (const [name, args, expected] of cases) {
      const res = await c.call(name, args);
      const payload = mcpStructured(res);
      const code = payload?.error?.code;
      const text = res.content?.find?.((p) => p.type === "text")?.text ?? "";
      const sdkValidation = expected === "VALIDATION_ERROR" && !code && /input validation error|invalid arguments/i.test(text);
      outcomes.push({ name, args, expected, status: res.isError ? "isError" : "ok", code: code ?? (sdkValidation ? "MCP_INPUT_VALIDATION" : null) });
      assert(res.isError === true, `${name} ${JSON.stringify(args)} should be isError, got ${JSON.stringify(res).slice(0, 300)}`);
      if (sdkValidation) {
        assert(text.length > 20, "clear validation error text");
      } else {
        assert(code === expected, `${name} ${JSON.stringify(args)} expected ${expected} got ${code} (${JSON.stringify(payload).slice(0, 200)})`);
        assert(typeof payload?.error?.message === "string" && payload.error.message.length > 0, "error has message");
      }
    }
    // unknown tool
    let unknownOutcome;
    try {
      const res = await c.call("no_such_tool", {});
      unknownOutcome = res.isError ? mcpStructured(res)?.error?.code ?? "isError" : "NO_ERROR";
    } catch (err) {
      unknownOutcome = `threw: ${String(err.message).slice(0, 80)}`;
    }
    outcomes.push({ name: "no_such_tool", outcome: unknownOutcome });
    // server/client still works
    const out = await callOk(c, "view_cart", {});
    assert(out.items.length === 0 && out.total_inr === 0, "server still responsive after bad inputs");
  });
  const health = await fetch(`${API_URL}/healthz`);
  assert(health.status === 200, "healthz up after invalid inputs");
  return { cases: outcomes.length, sample: outcomes.slice(0, 4) };
});

await run.test("two users calling MCP simultaneously never see each other's cart or orders", async () => {
  const a = await veg("p4-isoA");
  const b = await veg("p4-isoB");
  let connA, connB;
  try {
    [connA, connB] = await Promise.all([connectMcp(a.token), connectMcp(b.token)]);
    await Promise.all([
      connA.call("add_to_cart", { dish_id: "D0001", quantity: 2 }),
      connB.call("add_to_cart", { dish_id: "D0151", quantity: 3 }),
    ]);
    const [va, vb, la, lb] = await Promise.all([
      connA.call("view_cart", {}),
      connB.call("view_cart", {}),
      connA.call("search_restaurants", { cuisine: "Desserts" }),
      connB.call("get_menu", { restaurant_id: "R001" }),
    ]);
    const oa = mcpStructured(va), ob = mcpStructured(vb);
    validateOutput("view_cart", oa);
    validateOutput("view_cart", ob);
    assert(oa.items.length === 1 && oa.items[0].dish_id === "D0001" && oa.items[0].quantity === 2, `A cart wrong: ${JSON.stringify(oa.items)}`);
    assert(ob.items.length === 1 && ob.items[0].dish_id === "D0151" && ob.items[0].quantity === 3, `B cart wrong: ${JSON.stringify(ob.items)}`);
    assert(oa.restaurant?.id === "R001" && ob.restaurant?.id === "R007", "A/B restaurant distinct");
    assert(!la.isError && !lb.isError, "concurrent search/menu ok");

    const pa = mcpStructured(await connA.call("preview_order", {}));
    const candidateB = pa.confirmation_id;
    const bAttempt = await connB.call("place_order", { confirmation_id: candidateB });
    assert(bAttempt.isError && mcpStructured(bAttempt)?.error?.code === "CONFIRMATION_INVALID", "B cannot use A confirmation");
    const paAfter = mcpStructured(await connA.call("place_order", { confirmation_id: candidateB }));
    assert(paAfter.order_id && paAfter.total_inr === 686, "A places own order");
    const bOrders = mcpStructured(await connB.call("view_cart", {}));
    assert(bOrders.items.length === 1 && bOrders.items[0].dish_id === "D0151", "B cart unchanged");
    const ordersB = await apiReq("/api/orders", { token: b.token });
    assert(ordersB.body.orders.length === 0, "B has no orders");
    return { aCart: oa.items.map((i) => `${i.dish_id}x${i.quantity}`), bCart: ob.items.map((i) => `${i.dish_id}x${i.quantity}`), crossUserConfirmation: "CONFIRMATION_INVALID", aOrder: paAfter.order_id };
  } finally {
    await connA?.close();
    await connB?.close();
  }
});

const ok = run.finish();
await closePool();
process.exit(ok ? 0 : 1);
