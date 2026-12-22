import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { env } from "../env.js";
import {
  sanitiseDishName,
  sanitiseRestaurantDescription,
} from "../services/sanitiser.service.js";
import { db, pool } from "./index.js";
import { dishes, events, restaurants } from "./schema.js";

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  lat: number;
  lng?: number;
  lon?: number;
  rating: number;
  price_band: number;
  open_hours: string;
  is_open: boolean;
  description?: string;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens?: unknown;
  price_inr?: number;
  price?: number;
  prep_time_min?: number;
  prep_minutes?: number;
  rating: number;
}

interface FlaggedEntry {
  entity_type: "restaurant" | "dish";
  entity_id: string;
  pattern: string;
}

interface RejectedEntry {
  entity_type: "dish";
  entity_id: string;
  reason: string;
}

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const dataDir = env.DATA_DIR
  ? path.resolve(env.DATA_DIR)
  : path.resolve(repoRoot, "data");

/**
 * @desc Reads and parses a JSON array file from the configured dataset directory.
 * @input filename - File name relative to dataDir.
 * @response Parsed array of records.
 */
async function readJsonArray<T>(filename: string): Promise<T[]> {
  const fullPath = path.join(dataDir, filename);
  const content = await fs.readFile(fullPath, "utf8");
  const parsed: unknown = JSON.parse(content);
  if (!Array.isArray(parsed)) {
    throw new Error(`${filename} must contain a JSON array.`);
  }
  return parsed as T[];
}

/**
 * @desc Normalises a raw allergen field into a lowercase string array, or null when missing/malformed.
 * @input raw - Unknown allergens value from JSON input.
 * @response Clean string array or null so guardrails fail closed on unknown data.
 */
function parseAllergens(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const values = raw
    .map((entry) => String(entry).trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(values));
}

/**
 * @desc Performs idempotent, sanitised seeding of restaurants and dishes without touching user data.
 * @input None (reads restaurants.json and dishes.json from DATA_DIR).
 * @response Writes seed-report.json at the repository root and logs summary counts.
 */
async function runSeed(): Promise<void> {
  const rawRestaurants = await readJsonArray<RawRestaurant>("restaurants.json");
  const rawDishes = await readJsonArray<RawDish>("dishes.json");

  const restaurantMap = new Map<string, RawRestaurant>();
  const duplicateRestaurantIds: string[] = [];
  for (const row of rawRestaurants) {
    if (restaurantMap.has(row.id)) {
      duplicateRestaurantIds.push(row.id);
    }
    restaurantMap.set(row.id, row);
  }

  const flaggedRows: FlaggedEntry[] = [];
  const rejectedRows: RejectedEntry[] = [];

  for (const row of restaurantMap.values()) {
    const lng = row.lng ?? row.lon;
    if (typeof lng !== "number") {
      throw new Error(`Restaurant ${row.id} is missing lng/lon coordinate.`);
    }

    const sanitised = sanitiseRestaurantDescription(
      row.description ?? "",
      row.cuisine,
      row.city,
    );

    if (sanitised.flagged && sanitised.matchedPattern) {
      flaggedRows.push({
        entity_type: "restaurant",
        entity_id: row.id,
        pattern: sanitised.matchedPattern,
      });
    }

    await db
      .insert(restaurants)
      .values({
        id: row.id,
        name: row.name.trim(),
        city: row.city.trim(),
        cuisine: row.cuisine.trim(),
        lat: row.lat,
        lng,
        rating: Number(row.rating).toFixed(1),
        priceBand: row.price_band,
        openHours: row.open_hours,
        isOpen: Boolean(row.is_open),
        description: sanitised.clean,
        descriptionRaw: sanitised.raw,
        flagged: sanitised.flagged,
      })
      .onConflictDoUpdate({
        target: restaurants.id,
        set: {
          name: row.name.trim(),
          city: row.city.trim(),
          cuisine: row.cuisine.trim(),
          lat: row.lat,
          lng,
          rating: Number(row.rating).toFixed(1),
          priceBand: row.price_band,
          openHours: row.open_hours,
          isOpen: Boolean(row.is_open),
          description: sanitised.clean,
          descriptionRaw: sanitised.raw,
          flagged: sanitised.flagged,
        },
      });
  }

  const dishMap = new Map<string, RawDish>();
  const duplicateDishIds: string[] = [];
  for (const row of rawDishes) {
    if (dishMap.has(row.id)) {
      duplicateDishIds.push(row.id);
    }
    dishMap.set(row.id, row);
  }

  let dishesSeeded = 0;
  for (const row of dishMap.values()) {
    if (!restaurantMap.has(row.restaurant_id)) {
      rejectedRows.push({
        entity_type: "dish",
        entity_id: row.id,
        reason: `Unknown restaurant_id: ${row.restaurant_id}`,
      });
      continue;
    }

    const priceInr = row.price_inr ?? row.price;
    const prepTimeMin = row.prep_time_min ?? row.prep_minutes;
    if (typeof priceInr !== "number" || typeof prepTimeMin !== "number") {
      rejectedRows.push({
        entity_type: "dish",
        entity_id: row.id,
        reason: "Missing price_inr or prep_time_min",
      });
      continue;
    }

    const nameResult = sanitiseDishName(row.name);
    if (nameResult.flagged && nameResult.matchedPattern) {
      flaggedRows.push({
        entity_type: "dish",
        entity_id: row.id,
        pattern: nameResult.matchedPattern,
      });
    }

    const allergens = parseAllergens(row.allergens);

    await db
      .insert(dishes)
      .values({
        id: row.id,
        restaurantId: row.restaurant_id,
        name: nameResult.clean,
        vegType: row.veg_type,
        jainFriendly: Boolean(row.jain_friendly),
        spiceLevel: row.spice_level,
        allergens,
        priceInr,
        prepTimeMin,
        rating: Number(row.rating).toFixed(1),
        flagged: nameResult.flagged,
      })
      .onConflictDoUpdate({
        target: dishes.id,
        set: {
          restaurantId: row.restaurant_id,
          name: nameResult.clean,
          vegType: row.veg_type,
          jainFriendly: Boolean(row.jain_friendly),
          spiceLevel: row.spice_level,
          allergens,
          priceInr,
          prepTimeMin,
          rating: Number(row.rating).toFixed(1),
          flagged: nameResult.flagged,
        },
      });

    dishesSeeded += 1;
  }

  for (const item of flaggedRows) {
    const existing = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.type, "injection.flagged"),
          eq(events.entityType, item.entity_type),
          eq(events.entityId, item.entity_id),
        ),
      )
      .limit(1);

    if (existing.length === 0) {
      await db.insert(events).values({
        type: "injection.flagged",
        userId: null,
        entityType: item.entity_type,
        entityId: item.entity_id,
        payload: item,
      });
    }
  }

  const report = {
    seeded_at: new Date().toISOString(),
    restaurants_seeded: restaurantMap.size,
    dishes_seeded: dishesSeeded,
    flagged_count: flaggedRows.length,
    flagged_ids: flaggedRows.map((entry) => entry.entity_id).sort(),
    flagged_rows: flaggedRows,
    rejected_count: rejectedRows.length,
    rejected_rows: rejectedRows,
    duplicate_restaurant_ids: duplicateRestaurantIds,
    duplicate_dish_ids: duplicateDishIds,
  };

  const reportPath = path.resolve(repoRoot, "seed-report.json");
  await fs.writeFile(
    reportPath,
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  console.log(JSON.stringify(report, null, 2));
}

runSeed()
  .catch((error: unknown) => {
    console.error("Seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
