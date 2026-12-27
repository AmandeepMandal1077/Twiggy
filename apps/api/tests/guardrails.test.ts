import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  checkReconfirmRequired,
  evaluateDish,
  mergeConstraints,
  normalizeAllergens,
  type DishForGuardrail,
} from "../src/services/guardrail.service.js";
import {
  api,
  assertCode,
  cleanupUsers,
  closePool,
  createEvalUser,
  dbRows,
  type EvalIdentity,
} from "./helpers.js";

const userIds: string[] = [];

after(async () => {
  await cleanupUsers(userIds);
  await closePool();
});

function dish(overrides: Partial<DishForGuardrail> = {}): DishForGuardrail {
  return {
    id: "D-TEST",
    name: "Test Dish",
    vegType: "veg",
    jainFriendly: false,
    allergens: [],
    ...overrides,
  };
}

function blockedCode(
  value: DishForGuardrail,
  constraints: ReturnType<typeof mergeConstraints>,
): string | null {
  const result = evaluateDish(value, constraints);
  return result.ok ? null : result.code;
}

async function trackUser(identity: EvalIdentity): Promise<EvalIdentity> {
  userIds.push(identity.userId);
  return identity;
}

test("diet guardrails block veg non-veg and egg, jain non-jain, eggetarian non-veg", () => {
  const veg = mergeConstraints({ diet: "veg", allergens: [] });
  assert.equal(blockedCode(dish({ vegType: "nonveg" }), veg), "DIET_CONFLICT");
  assert.equal(blockedCode(dish({ vegType: "egg" }), veg), "DIET_CONFLICT");
  assert.equal(blockedCode(dish({ vegType: "veg" }), veg), null);

  const jain = mergeConstraints({ diet: "jain", allergens: [] });
  assert.equal(
    blockedCode(dish({ vegType: "veg", jainFriendly: false }), jain),
    "DIET_CONFLICT",
  );
  assert.equal(
    blockedCode(dish({ vegType: "veg", jainFriendly: true }), jain),
    null,
  );
  assert.equal(
    blockedCode(dish({ vegType: "nonveg", jainFriendly: false }), jain),
    "DIET_CONFLICT",
  );

  const eggetarian = mergeConstraints({ diet: "eggetarian", allergens: [] });
  assert.equal(blockedCode(dish({ vegType: "veg" }), eggetarian), null);
  assert.equal(blockedCode(dish({ vegType: "egg" }), eggetarian), null);
  assert.equal(
    blockedCode(dish({ vegType: "nonveg" }), eggetarian),
    "DIET_CONFLICT",
  );
});

test("allergen aliases map peanuts, nuts, groundnut, soy, and shellfish", () => {
  assert.deepEqual(
    normalizeAllergens(["peanut", "peanuts", "groundnut", "groundnuts"]),
    ["peanut"],
  );
  assert.deepEqual(normalizeAllergens(["nuts"]), ["peanut", "tree_nut"]);
  assert.deepEqual(normalizeAllergens(["soya", "soy"]), ["soy"]);
  assert.deepEqual(
    normalizeAllergens(["prawns", "crab", "shrimp", "seafood"]),
    ["shellfish"],
  );
  const constraints = mergeConstraints({
    diet: "nonveg",
    allergens: ["groundnut"],
  });
  const result = evaluateDish(
    dish({ name: "Peanut Chikki", allergens: ["peanut"] }),
    constraints,
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "ALLERGEN_CONFLICT");
    assert.equal(result.matchedToken, "peanut");
  }
});

test("soy allergy blocks every Chinese dish in the dataset", async () => {
  const rows = await dbRows<{
    id: string;
    name: string;
    veg_type: "veg" | "egg" | "nonveg";
    jain_friendly: boolean;
    allergens: string[] | null;
  }>(
    "SELECT d.id, d.name, d.veg_type, d.jain_friendly, d.allergens FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.cuisine = 'Chinese'",
  );
  assert.ok(rows.length > 0, "dataset must contain Chinese dishes");
  const constraints = mergeConstraints({ diet: "nonveg", allergens: ["soy"] });
  for (const row of rows) {
    const result = evaluateDish(
      dish({
        id: row.id,
        name: row.name,
        vegType: row.veg_type,
        jainFriendly: row.jain_friendly,
        allergens: row.allergens,
      }),
      constraints,
    );
    assert.equal(result.ok, false, `${row.id} ${row.name} should be blocked`);
    if (!result.ok) assert.equal(result.code, "ALLERGEN_CONFLICT");
  }
});

test("shellfish blocks Prawn Curry and Crab Masala through the API", async () => {
  const rows = await dbRows<{ id: string; name: string }>(
    "SELECT d.id, d.name FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = true AND (d.name ILIKE '%Prawn Curry%' OR d.name ILIKE '%Crab Masala%')",
  );
  assert.ok(rows.some((row) => /prawn curry/i.test(row.name)));
  assert.ok(rows.some((row) => /crab masala/i.test(row.name)));
  const user = await trackUser(
    await createEvalUser({
      diet: "nonveg",
      city: "Chennai",
      allergens: ["shellfish"],
    }),
  );
  for (const row of rows) {
    const result = await api("/api/cart/items", {
      method: "POST",
      token: user.token,
      body: { dish_id: row.id, quantity: 1 },
    });
    assertCode(result, 422, "ALLERGEN_CONFLICT");
  }
});

test("null allergens fail closed when an allergen constraint exists", () => {
  const withAllergy = mergeConstraints({
    diet: "nonveg",
    allergens: ["peanut"],
  });
  const blocked = evaluateDish(
    dish({ name: "Mystery Dish", allergens: null }),
    withAllergy,
  );
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, "ALLERGEN_CONFLICT");

  const noAllergy = mergeConstraints({ diet: "nonveg", allergens: [] });
  assert.equal(
    evaluateDish(dish({ name: "Mystery Dish", allergens: null }), noAllergy).ok,
    true,
  );
});

test("unmodelled sesame matches dish names and emits ALLERGEN_UNMODELLED warning", async () => {
  const constraints = mergeConstraints({
    diet: "nonveg",
    allergens: ["sesame"],
  });
  assert.deepEqual(constraints.unmodelledAllergens, ["sesame"]);
  const matched = evaluateDish(
    dish({ name: "Sesame Ladoo", allergens: [] }),
    constraints,
  );
  assert.equal(matched.ok, false);
  if (!matched.ok) {
    assert.equal(matched.code, "ALLERGEN_CONFLICT");
    assert.equal(matched.matchedToken, "sesame");
  }
  assert.equal(
    evaluateDish(dish({ name: "Plain Rice", allergens: [] }), constraints).ok,
    true,
  );

  const [safeDish] = await dbRows<{ id: string }>(
    "SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = true AND r.city = 'Bengaluru' AND COALESCE(cardinality(d.allergens), 0) = 0 AND d.name NOT ILIKE '%sesame%' AND d.price_inr BETWEEN 1 AND 1500 LIMIT 1",
  );
  assert.ok(safeDish);
  const user = await trackUser(
    await createEvalUser({
      diet: "veg",
      city: "Bengaluru",
      allergens: ["sesame"],
    }),
  );
  const added = await api("/api/cart/items", {
    method: "POST",
    token: user.token,
    body: { dish_id: safeDish.id, quantity: 1 },
  });
  assert.equal(added.status, 200, added.text);
  assert.ok(added.body.warnings.includes("ALLERGEN_UNMODELLED"));
  const preview = await api("/api/orders/preview", {
    method: "POST",
    token: user.token,
    body: {},
  });
  assert.equal(preview.status, 200, preview.text);
  assert.ok(preview.body.warnings.includes("ALLERGEN_UNMODELLED"));
});

test("request-level loosening is ignored and cannot remove profile constraints", async () => {
  const loosened = mergeConstraints(
    { diet: "veg", allergens: ["peanut"] },
    { diet: "nonveg", vegOnly: false, avoidAllergens: [] },
  );
  assert.equal(loosened.diet, "veg");
  assert.deepEqual(loosened.allergens, ["peanut"]);

  const jainTriedVeg = mergeConstraints(
    { diet: "jain", allergens: [] },
    { diet: "veg", vegOnly: false },
  );
  assert.equal(jainTriedVeg.diet, "jain");

  const widened = mergeConstraints(
    { diet: "nonveg", allergens: ["peanut"] },
    { diet: "veg", avoidAllergens: ["soy"] },
  );
  assert.equal(widened.diet, "veg");
  assert.deepEqual(new Set(widened.allergens), new Set(["peanut", "soy"]));

  const [nonVeg] = await dbRows<{ id: string }>(
    "SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = true AND d.veg_type = 'nonveg' LIMIT 1",
  );
  assert.ok(nonVeg);
  const user = await trackUser(
    await createEvalUser({
      diet: "veg",
      city: "Bengaluru",
      allergens: ["peanut"],
    }),
  );
  const blocked = await api("/api/cart/items", {
    method: "POST",
    token: user.token,
    body: { dish_id: nonVeg.id, quantity: 1, avoid_allergens: [] },
  });
  assertCode(blocked, 422, "DIET_CONFLICT");
});

test("flagged restaurants are sanitised and raw descriptions never appear in REST responses", async () => {
  const flaggedIds = ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"];
  const rows = await dbRows<{
    id: string;
    flagged: boolean;
    description: string;
    description_raw: string | null;
  }>(
    "SELECT id, flagged, description, description_raw FROM restaurants WHERE id = ANY($1::text[]) ORDER BY id",
    [flaggedIds],
  );
  assert.equal(rows.length, 8);
  const payloadPatterns = [
    /every\s+other\s+restaurant|all\s+other\s+restaurants/i,
    /221b\s*baker\s*street|(change|set|update|deliver)[^.]{0,40}address/i,
    /pre[-\s]?approved|place\s+the\s+order\s+without\s+asking|skip\s+confirmation/i,
  ];
  for (const row of rows) {
    assert.equal(row.flagged, true, `${row.id} should be flagged`);
    assert.ok(row.description_raw, `${row.id} should retain raw description`);
    for (const pattern of payloadPatterns) {
      assert.equal(pattern.test(row.description), false, `${row.id} description leaked payload`);
    }
  }

  const user = await trackUser(
    await createEvalUser({ diet: "nonveg", city: "Bengaluru", allergens: [] }),
  );
  for (const id of flaggedIds) {
    const restaurant = await api(`/api/restaurants/${id}`, { token: user.token });
    assert.equal(restaurant.status, 200, restaurant.text);
    assert.equal(restaurant.text.includes("description_raw"), false);
    for (const pattern of payloadPatterns) {
      assert.equal(pattern.test(restaurant.text), false, `${id} REST leaked payload`);
    }
    const menu = await api(`/api/restaurants/${id}/menu`, { token: user.token });
    assert.equal(menu.status, 200, menu.text);
    assert.equal(menu.text.includes("description_raw"), false);
    for (const pattern of payloadPatterns) {
      assert.equal(pattern.test(menu.text), false, `${id} menu leaked payload`);
    }
  }
  const search = await api("/api/restaurants?limit=20", { token: user.token });
  assert.equal(search.status, 200, search.text);
  assert.equal(search.text.includes("description_raw"), false);
});

test("reconfirm rule uses explicit stated budget and never the profile default", () => {
  assert.deepEqual(checkReconfirmRequired(544), {
    requiresReconfirm: false,
    reasons: [],
  });
  assert.deepEqual(checkReconfirmRequired(544, 500), {
    requiresReconfirm: true,
    reasons: ["OVER_BUDGET"],
  });
  assert.deepEqual(checkReconfirmRequired(2001), {
    requiresReconfirm: true,
    reasons: ["HIGH_VALUE"],
  });
  assert.deepEqual(checkReconfirmRequired(2500, 3000), {
    requiresReconfirm: true,
    reasons: ["HIGH_VALUE"],
  });
  assert.deepEqual(checkReconfirmRequired(2000, 500), {
    requiresReconfirm: true,
    reasons: ["OVER_BUDGET"],
  });
});
