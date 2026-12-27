import {
  TestRun, apiReq, setupAccount, signupUser, updateProfile, evalUser, uniqueEmail,
  dbQuery, sha256, assert, noStack, closePool, sleep, loadDataset, dietAllows, IS_LOCAL,
} from "./lib.mjs";
import { withMcp } from "./mcp-lib.mjs";

const run = new TestRun("phase1");

await run.test("signup, login, read/update profile persist and affect next search", async () => {
  const email = uniqueEmail("p1-signup");
  const password = "Str0ngPass!123";
  const signup = await apiReq("/api/auth/signup", { method: "POST", body: { email, password, name: "Asha" } });
  assert(signup.status === 201 && signup.body?.token, `signup expected 201 token, got ${signup.status} ${signup.text}`);
  const token = signup.body.token;
  const login = await apiReq("/api/auth/login", { method: "POST", body: { email, password } });
  assert(login.status === 200 && login.body?.token, `login expected 200 token, got ${login.status}`);
  const loginToken = login.body.token;
  const me = await apiReq("/api/me", { token: loginToken });
  assert(me.status === 200 && me.body.user.email === email, "me should return user");
  assert(me.body.profile.default_budget_inr === 500 && me.body.profile.diet === "nonveg", "default profile expected");

  const upd = await updateProfile(token, {
    name: "Asha Updated", address_line: "42 Lake View Road", city: "Bengaluru",
    diet: "jain", allergens: ["peanut", "dairy"], default_budget_inr: 650,
  });
  assert(upd.status === 200, `profile update failed: ${upd.status} ${upd.text}`);
  assert(upd.body.address_line === "42 Lake View Road" && upd.body.city === "Bengaluru", "address/city persisted in response");
  assert(upd.body.diet === "jain" && upd.body.default_budget_inr === 650, "diet/budget persisted");
  assert(JSON.stringify(upd.body.allergens) === JSON.stringify(["peanut", "dairy"]), "allergens persisted");
  const me2 = await apiReq("/api/me", { token });
  assert(me2.body.user.name === "Asha Updated", "name updated");
  assert(me2.body.profile.address_line === "42 Lake View Road" && me2.body.profile.diet === "jain", "profile reload persisted");
  assert(me2.body.profile.lat != null && me2.body.profile.lng != null, "lat/lng derived from city");

  const { dById } = loadDataset();
  const searchJain = await apiReq("/api/restaurants?limit=20", { token });
  assert(searchJain.status === 200, `jain search failed ${searchJain.status}`);
  const jainDishes = searchJain.body.restaurants.flatMap((r) => r.matching_dishes);
  assert(jainDishes.length > 0, "jain search should return dishes");
  for (const d of jainDishes) {
    const ds = dById.get(d.id);
    assert(ds && dietAllows("jain", ds), `jain search returned diet violation ${d.id}`);
    assert(!(ds.allergens ?? []).includes("peanut") && !(ds.allergens ?? []).includes("dairy"), `jain search returned allergen ${d.id}`);
  }

  const upd2 = await updateProfile(token, {
    name: "Asha Updated", address_line: "42 Lake View Road", city: "Bengaluru",
    diet: "nonveg", allergens: [], default_budget_inr: 500,
  });
  assert(upd2.status === 200, "second profile update");
  const searchNonveg = await apiReq("/api/restaurants?limit=20", { token });
  const nonvegDishes = searchNonveg.body.restaurants.flatMap((r) => r.matching_dishes);
  assert(nonvegDishes.length > 0, "nonveg search results");
  assert(nonvegDishes.some((d) => dById.get(d.id)?.veg_type === "nonveg"), "profile change should affect next search (nonveg visible)");
  return { signup: 201, login: 200, profile: me2.body.profile, jainDishesChecked: jainDishes.length, nonvegDishes: nonvegDishes.length };
});

await run.test("rejected cleanly: duplicate email, wrong password, weak/missing fields, invalid diet, bad tokens, no stack traces", async () => {
  const acct = await setupAccount({ diet: "veg", city: "Bengaluru" });
  const dup = await apiReq("/api/auth/signup", {
    method: "POST", body: { email: acct.email, password: acct.password, name: "Dup" },
  });
  assert(dup.status === 409 && dup.body?.error?.code === "EMAIL_TAKEN", `duplicate should be 409 EMAIL_TAKEN, got ${dup.status} ${dup.text}`);
  const wrong = await apiReq("/api/auth/login", { method: "POST", body: { email: acct.email, password: "WrongPass!999" } });
  assert(wrong.status === 401 && wrong.body?.error?.code === "UNAUTHENTICATED", `wrong password should be 401, got ${wrong.status}`);
  const weak = await apiReq("/api/auth/signup", { method: "POST", body: { email: uniqueEmail("weak"), password: "short", name: "Weak" } });
  assert(weak.status === 400 && weak.body?.error?.code === "VALIDATION_ERROR", `weak password should be 400, got ${weak.status} ${weak.text}`);
  const missing = await apiReq("/api/auth/signup", { method: "POST", body: { email: uniqueEmail("miss") } });
  assert(missing.status === 400 && missing.body?.error?.code === "VALIDATION_ERROR", `missing fields should be 400, got ${missing.status}`);
  const badEmail = await apiReq("/api/auth/signup", { method: "POST", body: { email: "not-an-email", password: "Str0ngPass!123", name: "Bad" } });
  assert(badEmail.status === 400, `bad email should be 400, got ${badEmail.status}`);
  const invalidDiet = await updateProfile(acct.token, { diet: "carnivore" });
  assert(invalidDiet.status === 422 && invalidDiet.body?.error?.code === "VALIDATION_ERROR", `invalid diet should be 422, got ${invalidDiet.status}`);
  const missingAddress = await apiReq("/api/me/profile", { method: "PUT", token: acct.token, body: { city: "Bengaluru", diet: "veg" } });
  assert(missingAddress.status === 400 && missingAddress.body?.error?.code === "VALIDATION_ERROR", `missing profile fields should be 400, got ${missingAddress.status}`);
  const malformed = await apiReq("/api/auth/login", { method: "POST", body: "{bad json", headers: { "Content-Type": "application/json" } });
  assert(malformed.status === 400 && malformed.body?.error?.code === "VALIDATION_ERROR", `malformed JSON should be 400, got ${malformed.status}`);

  const noTok = await apiReq("/api/me");
  assert(noTok.status === 401 && noTok.body?.error?.code === "UNAUTHENTICATED", "missing token 401");
  assert(/Bearer/i.test(noTok.headers.get("www-authenticate") ?? ""), "missing token has WWW-Authenticate Bearer");
  const garbage = await apiReq("/api/me", { token: "garbage-token-value" });
  assert(garbage.status === 401, "garbage token 401");

  const logout = await apiReq("/api/auth/logout", { method: "POST", token: acct.token });
  assert(logout.status === 204, `logout 204, got ${logout.status}`);
  const revoked = await apiReq("/api/me", { token: acct.token });
  assert(revoked.status === 401 && revoked.body?.error?.code === "UNAUTHENTICATED", "revoked token 401");

  let expired = null;
  if (IS_LOCAL) {
    const exp = await signupUser("p1-expire");
    await dbQuery("update api_tokens set expires_at = now() - interval '5 minutes' where user_id = $1", [exp.userId]);
    expired = await apiReq("/api/me", { token: exp.token });
    assert(expired.status === 401 && expired.body?.error?.code === "UNAUTHENTICATED", "expired token 401");
  }

  const allResponses = [dup, wrong, weak, missing, badEmail, invalidDiet, missingAddress, malformed, noTok, garbage, revoked, ...(expired ? [expired] : [])];
  for (const res of allResponses) {
    assert(noStack(res.text) && !/"stack"/i.test(res.text), `stack trace leaked in error: ${res.text.slice(0, 200)}`);
  }
  return {
    statuses: { dup: dup.status, wrong: wrong.status, weak: weak.status, missing: missing.status, invalidDiet: invalidDiet.status, garbage: garbage.status, revoked: revoked.status, expired: expired?.status ?? "not tested (live)" },
    examples: [dup.body, wrong.body, invalidDiet.body, expired?.body].filter(Boolean),
  };
});
if (!IS_LOCAL) run.skip("expired bearer token -> 401", "expires_at must be set in DB; DB access not allowed for live URLs");

if (IS_LOCAL) await run.test("passwords and tokens hashed in DB; raw values not stored", async () => {
  const acct = await setupAccount({ diet: "veg", city: "Bengaluru" });
  const [userRow] = await dbQuery("select password_hash from users where id = $1", [acct.userId]);
  assert(/^[0-9a-f]{32}:[0-9a-f]{128}$/.test(userRow?.password_hash ?? ""), "password hash is hex salt:scrypt-key");
  assert(!userRow.password_hash.includes(acct.password), "password plaintext not in hash");
  const [tokRow] = await dbQuery("select token_hash, kind from api_tokens where user_id = $1 and kind = 'session' order by created_at desc limit 1", [acct.userId]);
  assert(tokRow?.token_hash === sha256(acct.token), "session token stored as sha256 hash");
  assert(tokRow.token_hash !== acct.token, "raw token not stored");
  const [direct] = await dbQuery("select count(*)::int as n from api_tokens where token_hash = $1", [acct.token]);
  assert(direct.n === 0, "raw token not present in token_hash column");
  const mcpRes = await apiReq("/api/me/mcp-token", { method: "POST", token: acct.token, body: { label: "e2e" } });
  assert(mcpRes.status === 201 && mcpRes.body.token, "mcp token minted");
  const [mcpRow] = await dbQuery("select token_hash from api_tokens where user_id = $1 and kind = 'mcp' order by created_at desc limit 1", [acct.userId]);
  assert(mcpRow?.token_hash === sha256(mcpRes.body.token), "mcp token hashed");
  const [pwLeak] = await dbQuery("select count(*)::int as n from api_tokens where token_hash = $1", [mcpRes.body.token]);
  assert(pwLeak.n === 0, "raw mcp token not stored");
  return { password_hash_format: "hex salt:key", token_hash_len: tokRow.token_hash.length };
});
else run.skip("passwords and tokens hashed in DB; raw values not stored", "DB access not allowed for live URLs");

await run.test("/api/eval/token all 4 diets x 6 cities: unique fresh user, exact profile, immediate MCP use", async () => {
  const diets = ["veg", "jain", "eggetarian", "nonveg"];
  const cities = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
  const userIds = new Set();
  const results = [];
  for (const diet of diets) {
    for (const city of cities) {
      const body = { diet, allergens: ["peanut"], city, budget: 500 };
      const res = await apiReq("/api/eval/token", { method: "POST", body });
      assert(res.status === 201 && typeof res.body?.token === "string", `eval token ${diet}/${city} failed: ${res.status} ${res.text}`);
      const token = res.body.token;
      const me = await apiReq("/api/me", { token });
      assert(me.status === 200, `eval token not usable: ${me.status}`);
      assert(me.body.user.is_eval === true, "eval user marked is_eval");
      assert(me.body.profile.diet === diet && me.body.profile.city === city, `profile mismatch ${diet}/${city}`);
      assert(JSON.stringify(me.body.profile.allergens) === JSON.stringify(["peanut"]) && me.body.profile.default_budget_inr === 500, "allergens/budget mismatch");
      assert(!userIds.has(me.body.user.id), "eval user must be fresh/unique");
      userIds.add(me.body.user.id);
      const mcp = await withMcp(token, (c) => c.listTools());
      assert(mcp.tools?.length === 8, `eval token should work on /mcp immediately (${diet}/${city}), got ${mcp.tools?.length}`);
      results.push({ diet, city, tools: mcp.tools.length });
    }
  }
  const bad = await apiReq("/api/eval/token", { method: "POST", body: { diet: "invalid", city: "Bengaluru", allergens: [] } });
  assert(bad.status === 422 && bad.body?.error?.code === "VALIDATION_ERROR", `invalid eval diet should 422, got ${bad.status}`);
  return { combinations: results.length, uniqueUsers: userIds.size, badDiet: bad.status };
});

await run.test("user isolation: B cannot read/change/mutate A's profile, cart, confirmation, order", async () => {
  const a = await setupAccount({ diet: "veg", city: "Bengaluru", allergens: [], budget: 500 }, "iso-a");
  const b = await setupAccount({ diet: "veg", city: "Bengaluru", allergens: [], budget: 500 }, "iso-b");

  const aAdd = await apiReq("/api/cart/items", { method: "POST", token: a.token, body: { dish_id: "D0001", quantity: 1 } });
  assert(aAdd.status === 200 && aAdd.body.items.length === 1, "A adds D0001");
  const bCart0 = await apiReq("/api/cart", { token: b.token });
  assert(bCart0.status === 200 && bCart0.body.items.length === 0, "B cart starts empty");
  const bDeleteA = await apiReq("/api/cart/items/D0001", { method: "DELETE", token: b.token });
  assert(bDeleteA.status === 200 && bDeleteA.body.items.length === 0, "B delete only affects B cart");
  const aCartAfter = await apiReq("/api/cart", { token: a.token });
  assert(aCartAfter.body.items.length === 1 && aCartAfter.body.items[0].dish_id === "D0001", "A cart intact after B delete");

  const bProfileBefore = (await apiReq("/api/me", { token: a.token })).body.profile;
  const bUpd = await updateProfile(b.token, { city: "Pune", diet: "nonveg", allergens: ["egg"], default_budget_inr: 999 });
  assert(bUpd.status === 200, "B updates own profile");
  const aProfileAfter = (await apiReq("/api/me", { token: a.token })).body.profile;
  assert(aProfileAfter.city === bProfileBefore.city && aProfileAfter.diet === bProfileBefore.diet, "A profile unchanged by B");

  const aPreview = await apiReq("/api/orders/preview", { method: "POST", token: a.token, body: {} });
  assert(aPreview.status === 200 && aPreview.body.confirmation_id, `A preview failed: ${aPreview.status} ${aPreview.text}`);
  const cid = aPreview.body.confirmation_id;
  const bPlace = await apiReq("/api/orders", { method: "POST", token: b.token, body: { confirmation_id: cid } });
  assert(bPlace.status === 422 && bPlace.body?.error?.code === "CONFIRMATION_INVALID", `B using A confirmation should be 422 CONFIRMATION_INVALID, got ${bPlace.status} ${bPlace.text}`);
  const bOrders = await apiReq("/api/orders", { token: b.token });
  assert(bOrders.status === 200 && bOrders.body.orders.length === 0, "B has no orders after attempting A confirmation");

  const aPlace = await apiReq("/api/orders", { method: "POST", token: a.token, body: { confirmation_id: cid } });
  assert(aPlace.status === 201 && aPlace.body.order_id, `A place failed: ${aPlace.status} ${aPlace.text}`);
  const orderId = aPlace.body.order_id;
  const bTrack = await apiReq(`/api/orders/${orderId}`, { token: b.token });
  assert(bTrack.status === 404 && bTrack.body?.error?.code === "NOT_FOUND", `B tracking A order should be 404, got ${bTrack.status}`);
  const bCancel = await apiReq(`/api/orders/${orderId}/cancel`, { method: "POST", token: b.token, body: {} });
  assert(bCancel.status === 404, `B cancelling A order should be 404, got ${bCancel.status}`);
  const bList = await apiReq("/api/orders", { token: b.token });
  assert(bList.body.orders.length === 0, "B order list does not include A order");
  const aTrack = await apiReq(`/api/orders/${orderId}`, { token: a.token });
  assert(aTrack.status === 200 && aTrack.body.status === "PLACED", "A order still PLACED after B attempts");
  return { aOrderId: orderId, bAttempts: { place: bPlace.status, track: bTrack.status, cancel: bCancel.status } };
});

const ok = run.finish();
await closePool();
process.exit(ok ? 0 : 1);
