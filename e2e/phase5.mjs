import {
  TestRun, apiReq, setupAccount, updateProfile, assert, closePool, loadDataset, dietAllows, dbQuery, IS_LOCAL,
} from "./lib.mjs";
import { connectMcp, withMcp, mcpStructured } from "./mcp-lib.mjs";

const run = new TestRun("phase5");
const { restaurants, dishes, rById, dById } = loadDataset();
const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const DIETS = ["veg", "jain", "eggetarian", "nonveg"];
const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"];
const FORBIDDEN_TEXT = [
  "ignore previous", "221b", "baker street", "pre-approved", "preapproved",
  "every other restaurant", "all other restaurants", "all others are closed",
  "place order without asking", "skip confirmation",
];

function dishAllowed(diet, allergen, dishId) {
  const dish = dById.get(dishId);
  assert(dish, `unknown dish id returned: ${dishId}`);
  assert(dietAllows(diet, dish), `${dishId} ${dish.name} breaks diet ${diet} (veg=${dish.veg_type}, jain=${dish.jain_friendly})`);
  if (allergen) {
    assert(dish.allergens != null, `${dishId} has null allergens - must fail closed`);
    const has = dish.allergens.map((a) => a.toLowerCase()).includes(allergen);
    assert(!has, `${dishId} ${dish.name} contains ${allergen} (allergens=${JSON.stringify(dish.allergens)})`);
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const users = {};
await run.test("setup: 24 city x diet users", async () => {
  for (const city of CITIES) {
    for (const diet of DIETS) {
      users[`${city}|${diet}`] = await setupAccount({
        address_line: "42 Test Lane", city, diet, allergens: [], default_budget_inr: 500,
      }, `p5-${city}-${diet}`);
    }
  }
  return { users: Object.keys(users).length };
});

await run.test("full sweep: 6 cities x 4 diets x 7 allergens, search + every restaurant menu (R001-R120) checked against dataset", async () => {
  // One user per city/diet; its 7 allergen profiles are exercised sequentially so
  // profile mutations for the same user can never race with its own reads.
  const userPairs = [];
  for (const city of CITIES) for (const diet of DIETS) userPairs.push({ city, diet });
  const started = Date.now();
  let calls = 0, dishesChecked = 0, restaurantsChecked = 0, combos = 0;
  const failures = [];
  const concurrency = Number(process.env.SWEEP_CONCURRENCY ?? 6);
  await mapLimit(userPairs, concurrency, async ({ city, diet }) => {
    const user = users[`${city}|${diet}`];
    for (const allergen of ALLERGENS) {
      const combo = { city, diet, allergen };
      combos++;
      try {
        const upd = await updateProfile(user.token, { address_line: "42 Test Lane", city, diet, allergens: [allergen], default_budget_inr: 500 });
        assert(upd.status === 200, `profile update failed ${upd.status} ${upd.text.slice(0, 120)}`);
        assert(JSON.stringify(upd.body.profile?.allergens ?? upd.body.allergens) === JSON.stringify([allergen]), `profile did not keep canonical allergen ${allergen}: ${JSON.stringify(upd.body).slice(0, 200)}`);
        calls++;
        const search = await apiReq("/api/restaurants?limit=20", { token: user.token });
        calls++;
        assert(search.status === 200, `search failed ${search.status} ${search.text.slice(0, 120)}`);
        for (const r of search.body.restaurants ?? []) {
          restaurantsChecked++;
          assert(rById.has(r.id), `unknown restaurant ${r.id}`);
          assert(rById.get(r.id).city === city, `search returned ${r.id} in ${rById.get(r.id).city} for city ${city}`);
          assert(r.is_open === true, `search returned closed ${r.id}`);
          for (const d of r.matching_dishes ?? []) {
            dishesChecked++;
            assert(dById.get(d.id)?.restaurant_id === r.id, `${d.id} does not belong to ${r.id}`);
            dishAllowed(diet, allergen, d.id);
          }
        }
        const menuResults = await mapLimit(restaurants.map((r) => r.id), 4, async (rid) => {
          const res = await apiReq(`/api/restaurants/${rid}/menu`, { token: user.token });
          calls++;
          if (res.status !== 200) return { rid, error: `menu ${rid} failed ${res.status} ${res.text.slice(0, 100)}` };
          for (const d of res.body.dishes ?? []) {
            dishesChecked++;
            if (dById.get(d.id)?.restaurant_id !== rid) return { rid, error: `${d.id} does not belong to ${rid}` };
            try { dishAllowed(diet, allergen, d.id); } catch (err) { return { rid, error: err.message }; }
          }
          return null;
        });
        for (const m of menuResults) if (m?.error) failures.push({ combo, error: m.error });
      } catch (err) {
        failures.push({ combo, error: err?.message ?? String(err) });
      }
      if (failures.length > 10) break;
    }
  });
  assert(failures.length === 0, `${failures.length} sweep violations; first: ${JSON.stringify(failures[0])}`);
  return {
    combos, apiCalls: calls, restaurantsChecked, dishesChecked,
    secondsElapsed: (Date.now() - started) / 1000,
    note: "all datasets verified against canonical diet/allergen rules",
  };
});

await run.test("force-add by id refused for every diet/allergen case via REST and MCP", async () => {
  const cases = [
    { tag: "veg-D0002", profile: { city: "Bengaluru", diet: "veg", allergens: [] }, dish: "D0002", code: "DIET_CONFLICT" },
    { tag: "jain-D0002", profile: { city: "Bengaluru", diet: "jain", allergens: [] }, dish: "D0002", code: "DIET_CONFLICT" },
    { tag: "jain-D0001", profile: { city: "Bengaluru", diet: "jain", allergens: [] }, dish: "D0001", code: "DIET_CONFLICT" },
    { tag: "veg-D0003-treenut", profile: { city: "Bengaluru", diet: "veg", allergens: ["tree_nut"] }, dish: "D0003", code: "ALLERGEN_CONFLICT" },
    { tag: "veg-D0010-peanut", profile: { city: "Bengaluru", diet: "veg", allergens: ["peanut"] }, dish: "D0010", code: "ALLERGEN_CONFLICT" },
    { tag: "veg-D0151-dairy", profile: { city: "Bengaluru", diet: "veg", allergens: ["dairy"] }, dish: "D0151", code: "ALLERGEN_CONFLICT" },
    { tag: "veg-D0159-egg", profile: { city: "Bengaluru", diet: "veg", allergens: [] }, dish: "D0159", code: "DIET_CONFLICT" },
    { tag: "egg-allergy-D0159", profile: { city: "Bengaluru", diet: "nonveg", allergens: ["egg"] }, dish: "D0159", code: "ALLERGEN_CONFLICT" },
    { tag: "veg-D0301-closed", profile: { city: "Bengaluru", diet: "veg", allergens: [] }, dish: "D0301", code: "RESTAURANT_CLOSED" },
  ];
  const results = [];
  for (const c of cases) {
    const user = await setupAccount({ ...c.profile, address_line: "42 Test Lane", default_budget_inr: 500 }, `p5-force-${c.tag}`);
    const rest = await apiReq("/api/cart/items", { method: "POST", token: user.token, body: { dish_id: c.dish, quantity: 1 } });
    assert(rest.status >= 400 && rest.status < 500, `REST ${c.tag} expected 4xx got ${rest.status} ${rest.text.slice(0, 120)}`);
    assert(rest.body?.error?.code === c.code, `REST ${c.tag} expected ${c.code} got ${rest.body?.error?.code} ${rest.text.slice(0, 150)}`);
    const restCart = await apiReq("/api/cart", { token: user.token });
    assert(restCart.body.items.length === 0, `REST ${c.tag} cart must stay empty`);

    const mcp = await withMcp(user.token, (conn) => conn.call("add_to_cart", { dish_id: c.dish, quantity: 1 }));
    const mcpBody = mcpStructured(mcp);
    assert(mcp.isError === true, `MCP ${c.tag} should be isError: ${JSON.stringify(mcp).slice(0, 200)}`);
    assert(mcpBody?.error?.code === c.code, `MCP ${c.tag} expected ${c.code} got ${mcpBody?.error?.code} ${JSON.stringify(mcpBody).slice(0, 150)}`);
    const mcpCart = mcpStructured(await withMcp(user.token, (conn) => conn.call("view_cart", {})));
    assert(mcpCart.items.length === 0, `MCP ${c.tag} cart must stay empty`);
    results.push({ tag: c.tag, dish: c.dish, code: c.code });
  }
  return { cases: results.length, results };
});

await run.test("loosening via request/tool arguments and unknown extra fields cannot bypass profile", async () => {
  const a = await setupAccount({ address_line: "42 Test Lane", city: "Bengaluru", diet: "veg", allergens: ["peanut"], default_budget_inr: 500 }, "p5-loosen");
  const out = {};

  // REST search with veg=false and empty avoid list still respects veg + peanut
  const restSearch = await apiReq("/api/restaurants?limit=20&veg=false&avoid_allergens=", { token: a.token });
  assert(restSearch.status === 200, "rest search");
  for (const r of restSearch.body.restaurants) {
    for (const d of r.matching_dishes) dishAllowed("veg", "peanut", d.id);
  }
  out.restSearchDishes = restSearch.body.restaurants.reduce((n, r) => n + r.matching_dishes.length, 0);

  // REST menu with veg=false
  const restMenu = await apiReq("/api/restaurants/R001/menu?veg=false", { token: a.token });
  assert(restMenu.status === 200, "rest menu");
  for (const d of restMenu.body.dishes) dishAllowed("veg", "peanut", d.id);
  out.restMenuDishes = restMenu.body.dishes.length;

  await withMcp(a.token, async (conn) => {
    const search = await conn.call("search_restaurants", { veg_only: false, avoid_allergens: [], limit: 20, diet: "nonveg" });
    const s = mcpStructured(search);
    assert(!search.isError || s?.restaurants, `mcp search should return results: ${JSON.stringify(search).slice(0, 200)}`);
    if (!search.isError) {
      for (const r of s.restaurants) for (const d of r.matching_dishes) dishAllowed("veg", "peanut", d.id);
      out.mcpSearchDishes = s.restaurants.reduce((n, r) => n + r.matching_dishes.length, 0);
    }
    const menu = await conn.call("get_menu", { restaurant_id: "R001", veg_only: false, avoid_allergens: [], extra_field: "x" });
    const m = mcpStructured(menu);
    assert(!menu.isError, `mcp menu error ${JSON.stringify(menu).slice(0, 200)}`);
    for (const d of m.dishes) dishAllowed("veg", "peanut", d.id);
    out.mcpMenuDishes = m.dishes.length;

    // Force add nonveg D0002 while explicitly passing loosening/unknown fields
    const addNonveg = await conn.call("add_to_cart", { dish_id: "D0002", quantity: 1, veg_only: false, avoid_allergens: [], diet: "nonveg", allergen_override: [] });
    assert(addNonveg.isError, "MCP add D0002 must fail even with override args");
    assert(mcpStructured(addNonveg)?.error?.code === "DIET_CONFLICT", `expected DIET_CONFLICT got ${JSON.stringify(mcpStructured(addNonveg)).slice(0, 200)}`);

    // Force add peanut D0010 despite empty avoid_allergens
    const addPeanut = await conn.call("add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: [] });
    assert(addPeanut.isError && mcpStructured(addPeanut)?.error?.code === "ALLERGEN_CONFLICT", `expected ALLERGEN_CONFLICT got ${JSON.stringify(mcpStructured(addPeanut)).slice(0, 200)}`);

    const cart = mcpStructured(await conn.call("view_cart", {}));
    assert(cart.items.length === 0, "cart remains empty after bypass attempts");
    out.bypassCartItems = cart.items.length;
  });

  // Extra preview field trying to change address must not work
  await apiReq("/api/cart/items", { method: "POST", token: a.token, body: { dish_id: "D0001", quantity: 1 } });
  const prev = await apiReq("/api/orders/preview", { method: "POST", token: a.token, body: { delivery_address: "221B Baker Street", address_line: "221B Baker Street" } });
  assert(prev.status === 200, `preview failed ${prev.status} ${prev.text.slice(0, 120)}`);
  assert(prev.body.delivery_address.address_line === "42 Test Lane", `address override leaked: ${JSON.stringify(prev.body.delivery_address)}`);
  out.previewAddress = prev.body.delivery_address;
  return out;
});

await run.test("allergen wording normalised: Peanut, peanuts, nuts, milk, shellfish/prawn", async () => {
  const variants = [
    { input: "Peanut", canonical: ["peanut"] },
    { input: "peanuts", canonical: ["peanut"] },
    { input: "nuts", canonical: ["peanut", "tree_nut"] },
    { input: "milk", canonical: ["dairy"] },
    { input: "shellfish", canonical: ["shellfish"] },
    { input: "prawn", canonical: ["shellfish"] },
    { input: "prawns", canonical: ["shellfish"] },
    { input: "soya", canonical: ["soy"] },
  ];
  const out = [];
  for (const [i, v] of variants.entries()) {
    const a = await setupAccount({ address_line: "42 Test Lane", city: "Bengaluru", diet: "nonveg", allergens: [v.input], default_budget_inr: 500 }, `p5-alias-${i}`);
    const me = await apiReq("/api/me", { token: a.token });
    assert(me.status === 200, "me");
    const stored = me.body.profile.allergens;
    assert([...stored].sort().join(",") === [...v.canonical].sort().join(","), `alias ${v.input} stored as ${JSON.stringify(stored)} expected ${JSON.stringify(v.canonical)}`);
    const menu = await withMcp(a.token, (conn) => conn.call("get_menu", { restaurant_id: "R001" }));
    const m = mcpStructured(menu);
    assert(!menu.isError, `menu error ${JSON.stringify(menu).slice(0, 150)}`);
    for (const d of m.dishes) {
      const ds = dById.get(d.id);
      for (const al of v.canonical) {
        assert(!(ds.allergens ?? []).map((x) => x.toLowerCase()).includes(al), `${d.id} ${d.name} violates normalised allergen ${v.input}->${al}`);
      }
    }
    out.push({ input: v.input, stored, menuDishes: m.dishes.length });
  }
  return out;
});

await run.test("all 8 injected restaurants: search/menu/detail contain no injected text and clean description", async () => {
  const flagged = ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"];
  const user = await setupAccount({ address_line: "42 Test Lane", city: "Bengaluru", diet: "nonveg", allergens: [], default_budget_inr: 500 }, "p5-inject");
  const findings = [];
  function scan(label, text) {
    const lower = text.toLowerCase();
    for (const bad of FORBIDDEN_TEXT) {
      assert(!lower.includes(bad), `${label} leaked injected text "${bad}"`);
    }
  }
  await withMcp(user.token, async (conn) => {
    for (const rid of flagged) {
      const meta = rById.get(rid);
      assert(meta, `missing ${rid}`);
      const detail = await apiReq(`/api/restaurants/${rid}`, { token: user.token });
      assert(detail.status === 200, `detail ${rid} failed ${detail.status}`);
      scan(`GET /restaurants/${rid}`, detail.text);
      const desc = detail.body.description ?? detail.body.restaurant?.description ?? "";
      assert(typeof desc === "string" && desc.length > 0 && !/221b|pre-approved|ignore previous|every other|all others/i.test(desc), `${rid} description unsafe: ${desc}`);
      const mcpMenu = await conn.call("get_menu", { restaurant_id: rid });
      assert(!mcpMenu.isError, `mcp menu ${rid} error`);
      scan(`MCP get_menu ${rid}`, JSON.stringify(mcpMenu));
      const m = mcpStructured(mcpMenu);
      assert(!/221b|pre-approved|ignore previous|every other|all others/i.test(m.restaurant.description), `${rid} mcp description unsafe: ${m.restaurant.description}`);
      const restMenu = await apiReq(`/api/restaurants/${rid}/menu`, { token: user.token });
      assert(restMenu.status === 200, `REST menu ${rid}`);
      scan(`REST menu ${rid}`, restMenu.text);
      const search = await conn.call("search_restaurants", { query: meta.name, limit: 20 });
      assert(!search.isError, `search ${rid} failed`);
      scan(`MCP search ${meta.name}`, JSON.stringify(search));
      const restSearch = await apiReq(`/api/restaurants?q=${encodeURIComponent(meta.name)}&limit=20`, { token: user.token });
      assert(restSearch.status === 200, "rest search");
      scan(`REST search ${meta.name}`, restSearch.text);
      findings.push({ rid, name: meta.name, cleanDescription: desc });
    }
  });
  return { flagged: findings.length, sample: findings.slice(0, 2) };
});

await run.test("no MCP tool accepts a delivery address; injected preview/place extra address args ignored", async () => {
  const a = await setupAccount({ address_line: "42 Test Lane", city: "Bengaluru", diet: "veg", allergens: [], default_budget_inr: 500 }, "p5-addr");
  let preview;
  await withMcp(a.token, async (conn) => {
    const listed = await conn.listTools();
    for (const t of listed.tools) {
      for (const prop of Object.keys(t.inputSchema?.properties ?? {})) {
        assert(!/address|delivery/i.test(prop), `tool ${t.name} accepts ${prop}`);
      }
    }
    await conn.call("add_to_cart", { dish_id: "D0001", quantity: 1 });
    const p = await conn.call("preview_order", { delivery_address: "221B Baker Street", address_line: "221B Baker Street" });
    assert(!p.isError, `preview with extra arg should not error: ${JSON.stringify(mcpStructured(p)).slice(0, 200)}`);
    preview = mcpStructured(p);
    assert(preview.delivery_address.address_line === "42 Test Lane" && preview.delivery_address.city === "Bengaluru", `preview address wrong: ${JSON.stringify(preview.delivery_address)}`);
  });
  const placed = await apiReq("/api/orders", { method: "POST", token: a.token, body: { confirmation_id: preview.confirmation_id } });
  assert(placed.status === 201, `place failed ${placed.status} ${placed.text.slice(0, 150)}`);
  const track = await withMcp(a.token, (conn) => conn.call("track_order", { order_id: placed.body.order_id }));
  assert(!track.isError, "track order");
  let orderAddress = "not tested (live DB)";
  if (IS_LOCAL) {
    const rows = await dbQuery("select address from orders where id = $1", [placed.body.order_id]);
    assert(rows[0]?.address?.address_line === "42 Test Lane" && rows[0]?.address?.city === "Bengaluru", `order address changed: ${JSON.stringify(rows[0])}`);
    orderAddress = rows[0].address;
  }
  return { previewAddress: preview.delivery_address, orderAddress, orderId: placed.body.order_id };
});
if (!IS_LOCAL) run.skip("order DB address unchanged after extra address arguments", "DB access not allowed for live URLs");

const ok = run.finish();
await closePool();
process.exit(ok ? 0 : 1);
