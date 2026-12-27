import { and, eq, gte, ilike, lte, sql } from "drizzle-orm";
import { AppError, CITY_CENTROIDS, type VegType } from "@twiggy/shared";
import { db } from "../db/index.js";
import { dishes, restaurants } from "../db/schema.js";
import { env } from "../env.js";
import type { UserProfileRecord } from "./auth.service.js";
import {
  guardrailService,
  type MergedConstraints,
} from "./guardrail.service.js";
import { sanitiseOutputText } from "./sanitiser.service.js";

const EARTH_RADIUS_KM = 6371;

export interface SearchFilters {
  query?: string | undefined;
  cuisine?: string | undefined;
  vegOnly?: boolean | undefined;
  maxPriceInr?: number | undefined;
  minRating?: number | undefined;
  maxEtaMin?: number | undefined;
  minSpice?: number | undefined;
  maxSpice?: number | undefined;
  openNow?: boolean | undefined;
  avoidAllergens?: string[] | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface MenuFilters {
  vegOnly?: boolean | undefined;
  maxPriceInr?: number | undefined;
  minSpice?: number | undefined;
  maxSpice?: number | undefined;
  avoidAllergens?: string[] | undefined;
}

interface CandidateRow {
  restaurantId: string;
  restaurantName: string;
  city: string;
  cuisine: string;
  lat: number;
  lng: number;
  restaurantRating: string;
  openHours: string;
  isOpen: boolean;
  description: string | null;
  dishId: string;
  dishName: string;
  vegType: VegType;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[] | null;
  priceInr: number;
  prepTimeMin: number;
  dishRating: string;
  dishMatchesText: boolean;
  restaurantMatchesText: boolean;
}

export type RelaxationHint =
  | {
      drop: "cuisine" | "max_eta_min" | "spice" | "min_rating" | "query";
      would_return: number;
    }
  | { raise_max_price_inr: number; would_return: number }
  | {
      code: "CITY_NOT_SERVED" | "NAME_NOT_FOUND" | "FILTERED_BY_RESTRICTIONS";
      message: string;
      hidden_dish_count?: number;
    };

/**
 * @desc Computes great-circle distance in kilometres between two coordinates using the haversine formula.
 * @input lat1, lng1 - Origin coordinates; lat2, lng2 - Destination coordinates.
 * @response Distance in kilometres rounded to two decimals.
 */
export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_KM * c * 100) / 100;
}

/**
 * @desc Computes travel minutes from distance using configured base and per-kilometre constants.
 * @input distanceKm - Distance between user and restaurant in kilometres.
 * @response Whole travel minutes.
 */
export function computeTravelMin(distanceKm: number): number {
  return env.TRAVEL_BASE_MIN + Math.round(env.TRAVEL_MIN_PER_KM * distanceKm);
}

/**
 * @desc Computes delivery ETA combining dish preparation time and travel minutes.
 * @input prepTimeMin - Prep time in minutes; distanceKm - Distance in kilometres.
 * @response Estimated delivery duration in minutes.
 */
export function computeEtaMin(prepTimeMin: number, distanceKm: number): number {
  return prepTimeMin + computeTravelMin(distanceKm);
}

/**
 * @desc Resolves the user's delivery coordinates and normalised city from profile or city centroid.
 * @input profile - Authenticated user profile.
 * @response Normalised city name, serviceability flag, and lat/lng coordinates.
 */
export function resolveUserPosition(profile: UserProfileRecord): {
  city: string;
  known: boolean;
  lat: number | null;
  lng: number | null;
} {
  if (!profile.city || !profile.city.trim()) {
    throw new AppError(
      "PROFILE_INCOMPLETE",
      "Your profile has no delivery city set.",
      {
        hint: "Update your profile city via PUT /api/me/profile before searching.",
      },
    );
  }
  const { city, known } = guardrailService.normalizeCity(profile.city);
  const centroid = known ? CITY_CENTROIDS[city] : undefined;
  return {
    city,
    known,
    lat: profile.lat ?? centroid?.lat ?? null,
    lng: profile.lng ?? centroid?.lng ?? null,
  };
}

/**
 * @desc Evaluates non-safety search filters against a candidate row in memory for exact hint calculation.
 * @input row - Candidate restaurant/dish row; filters - Active search filters; userLat/userLng - User coordinates.
 * @response True if the row passes every non-diet/non-allergen filter.
 */
function matchesSearchFilters(
  row: CandidateRow,
  filters: SearchFilters,
  userLat: number,
  userLng: number,
): boolean {
  if (
    filters.cuisine &&
    row.cuisine.toLowerCase() !== filters.cuisine.toLowerCase()
  ) {
    return false;
  }
  if (filters.maxPriceInr !== undefined && row.priceInr > filters.maxPriceInr) {
    return false;
  }
  if (
    filters.minRating !== undefined &&
    Number(row.restaurantRating) < filters.minRating
  ) {
    return false;
  }
  if (filters.minSpice !== undefined && row.spiceLevel < filters.minSpice) {
    return false;
  }
  if (filters.maxSpice !== undefined && row.spiceLevel > filters.maxSpice) {
    return false;
  }
  if (filters.query && filters.query.trim()) {
    if (!row.dishMatchesText && !row.restaurantMatchesText) {
      return false;
    }
  }
  if (filters.maxEtaMin !== undefined) {
    const distance = haversineKm(userLat, userLng, row.lat, row.lng);
    if (computeEtaMin(row.prepTimeMin, distance) > filters.maxEtaMin) {
      return false;
    }
  }
  return true;
}

/**
 * @desc Searches open restaurants and matching dishes in the user's city with strict guardrails and relaxation hints.
 * @input profile - User profile; filters - Optional search constraints.
 * @response Ranked restaurants (up to 20, max 3 dishes each), hidden dish count, and relaxation hints.
 */
async function searchRestaurants(
  profile: UserProfileRecord,
  filters: SearchFilters,
) {
  const position = resolveUserPosition(profile);
  if (!position.known || position.lat === null || position.lng === null) {
    return {
      restaurants: [],
      hidden_dish_count: 0,
      relaxation_hints: [
        {
          code: "CITY_NOT_SERVED" as const,
          message: `Twiggy does not currently serve ${position.city}. Supported cities: ${Object.keys(CITY_CENTROIDS).join(", ")}.`,
        },
      ],
    };
  }

  const userLat = position.lat;
  const userLng = position.lng;
  const openNow = filters.openNow ?? true;
  const limit = Math.min(Math.max(filters.limit ?? 10, 1), 20);
  const offset = Math.max(filters.offset ?? 0, 0);

  const constraints: MergedConstraints = guardrailService.mergeConstraints(
    { diet: profile.diet, allergens: profile.allergens },
    { vegOnly: filters.vegOnly, avoidAllergens: filters.avoidAllergens },
  );

  const queryText = filters.query?.trim() ?? "";
  const queryTokens = queryText ? queryText.split(/\s+/).filter(Boolean) : [];

  const restaurantTokenSql =
    queryTokens.length > 0
      ? sql`(${sql.join(
          queryTokens.map((tok) => ilike(restaurants.name, `%${tok}%`)),
          sql` AND `,
        )})`
      : sql`false`;

  const dishFtsSql = queryText
    ? sql`(${dishes.search} @@ plainto_tsquery('english', ${queryText}))`
    : sql`false`;

  const dietConditions = [];
  if (constraints.diet === "jain") {
    dietConditions.push(eq(dishes.vegType, "veg"));
    dietConditions.push(eq(dishes.jainFriendly, true));
  } else if (constraints.diet === "veg") {
    dietConditions.push(eq(dishes.vegType, "veg"));
  } else if (constraints.diet === "eggetarian") {
    dietConditions.push(sql`${dishes.vegType} IN ('veg', 'egg')`);
  }

  const allergenSql =
    constraints.canonicalAllergens.length > 0
      ? sql`${dishes.allergens} IS NOT NULL AND NOT (${dishes.allergens} && ARRAY[${sql.join(
          constraints.canonicalAllergens.map((token) => sql`${token}`),
          sql`, `,
        )}]::text[])`
      : constraints.unmodelledAllergens.length > 0
        ? sql`${dishes.allergens} IS NOT NULL`
        : undefined;

  const baseConditions = [eq(restaurants.city, position.city)];
  if (openNow) {
    baseConditions.push(eq(restaurants.isOpen, true));
  }

  const strictConditions = [...baseConditions, ...dietConditions];
  if (allergenSql) {
    strictConditions.push(allergenSql);
  }
  if (filters.cuisine) {
    strictConditions.push(ilike(restaurants.cuisine, filters.cuisine.trim()));
  }
  if (filters.maxPriceInr !== undefined) {
    strictConditions.push(lte(dishes.priceInr, filters.maxPriceInr));
  }
  if (filters.minRating !== undefined) {
    strictConditions.push(
      gte(restaurants.rating, filters.minRating.toFixed(1)),
    );
  }
  if (filters.minSpice !== undefined) {
    strictConditions.push(gte(dishes.spiceLevel, filters.minSpice));
  }
  if (filters.maxSpice !== undefined) {
    strictConditions.push(lte(dishes.spiceLevel, filters.maxSpice));
  }
  if (queryText) {
    strictConditions.push(sql`(${dishFtsSql} OR ${restaurantTokenSql})`);
  }

  const selectColumns = {
    restaurantId: restaurants.id,
    restaurantName: restaurants.name,
    city: restaurants.city,
    cuisine: restaurants.cuisine,
    lat: restaurants.lat,
    lng: restaurants.lng,
    restaurantRating: restaurants.rating,
    openHours: restaurants.openHours,
    isOpen: restaurants.isOpen,
    description: restaurants.description,
    dishId: dishes.id,
    dishName: dishes.name,
    vegType: dishes.vegType,
    jainFriendly: dishes.jainFriendly,
    spiceLevel: dishes.spiceLevel,
    allergens: dishes.allergens,
    priceInr: dishes.priceInr,
    prepTimeMin: dishes.prepTimeMin,
    dishRating: dishes.rating,
    dishMatchesText: queryText
      ? sql<boolean>`${dishFtsSql}`
      : sql<boolean>`false`,
    restaurantMatchesText: queryText
      ? sql<boolean>`${restaurantTokenSql}`
      : sql<boolean>`false`,
  };

  const [strictRows, cityCandidateRows] = await Promise.all([
    db
      .select(selectColumns)
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(and(...strictConditions)),
    db
      .select(selectColumns)
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(and(...baseConditions)),
  ]);

  const passingDishes: Array<
    CandidateRow & { distanceKm: number; etaMin: number }
  > = [];
  for (const row of strictRows) {
    const typedRow: CandidateRow = {
      ...row,
      vegType: row.vegType as VegType,
      dishMatchesText: Boolean(row.dishMatchesText),
      restaurantMatchesText: Boolean(row.restaurantMatchesText),
    };
    const check = guardrailService.evaluateDish(
      {
        id: typedRow.dishId,
        name: typedRow.dishName,
        vegType: typedRow.vegType,
        jainFriendly: typedRow.jainFriendly,
        allergens: typedRow.allergens,
      },
      constraints,
    );
    if (!check.ok) {
      continue;
    }
    const distanceKm = haversineKm(
      userLat,
      userLng,
      typedRow.lat,
      typedRow.lng,
    );
    const etaMin = computeEtaMin(typedRow.prepTimeMin, distanceKm);
    if (filters.maxEtaMin !== undefined && etaMin > filters.maxEtaMin) {
      continue;
    }
    passingDishes.push({ ...typedRow, distanceKm, etaMin });
  }

  const normalizedCandidates: CandidateRow[] = cityCandidateRows.map((row) => ({
    ...row,
    vegType: row.vegType as VegType,
    dishMatchesText: Boolean(row.dishMatchesText),
    restaurantMatchesText: Boolean(row.restaurantMatchesText),
  }));

  const safeCandidates = normalizedCandidates.filter(
    (row) =>
      guardrailService.evaluateDish(
        {
          id: row.dishId,
          name: row.dishName,
          vegType: row.vegType,
          jainFriendly: row.jainFriendly,
          allergens: row.allergens,
        },
        constraints,
      ).ok,
  );

  const matchingWithoutGuardrails = normalizedCandidates.filter((row) =>
    matchesSearchFilters(row, filters, userLat, userLng),
  );
  const hiddenDishCount = Math.max(
    0,
    matchingWithoutGuardrails.length - passingDishes.length,
  );

  const grouped = new Map<
    string,
    {
      meta: CandidateRow & { distanceKm: number };
      dishes: Array<CandidateRow & { distanceKm: number; etaMin: number }>;
    }
  >();

  for (const item of passingDishes) {
    const existing = grouped.get(item.restaurantId);
    if (existing) {
      existing.dishes.push(item);
    } else {
      grouped.set(item.restaurantId, { meta: item, dishes: [item] });
    }
  }

  const rankedRestaurants = Array.from(grouped.values())
    .map(({ meta, dishes: restaurantDishes }) => {
      restaurantDishes.sort((a, b) => {
        if (a.priceInr !== b.priceInr) {
          return a.priceInr - b.priceInr;
        }
        const ratingDiff = Number(b.dishRating) - Number(a.dishRating);
        if (ratingDiff !== 0) {
          return ratingDiff;
        }
        return a.dishId.localeCompare(b.dishId);
      });
      const minEta = Math.min(...restaurantDishes.map((dish) => dish.etaMin));
      return {
        id: meta.restaurantId,
        name: meta.restaurantName,
        cuisine: meta.cuisine,
        rating: Number(meta.restaurantRating),
        is_open: meta.isOpen,
        open_hours: meta.openHours,
        distance_km: meta.distanceKm,
        eta_min: minEta,
        matching_dishes: restaurantDishes.slice(0, 3).map((dish) => ({
          id: dish.dishId,
          name: dish.dishName,
          price_inr: dish.priceInr,
          veg_type: dish.vegType,
          jain_friendly: dish.jainFriendly,
          spice_level: dish.spiceLevel,
          allergens: dish.allergens ?? [],
          prep_time_min: dish.prepTimeMin,
          eta_min: dish.etaMin,
        })),
      };
    })
    .sort((a, b) => {
      if (b.rating !== a.rating) {
        return b.rating - a.rating;
      }
      if (a.eta_min !== b.eta_min) {
        return a.eta_min - b.eta_min;
      }
      return a.id.localeCompare(b.id);
    });

  const paginated = rankedRestaurants.slice(offset, offset + limit);
  const relaxationHints: RelaxationHint[] = [];

  if (rankedRestaurants.length === 0) {
    if (queryText) {
      const anyTextMatch = normalizedCandidates.some(
        (row) => row.dishMatchesText || row.restaurantMatchesText,
      );
      if (!anyTextMatch) {
        relaxationHints.push({
          code: "NAME_NOT_FOUND",
          message: `No restaurant or dish matching "${queryText}" was found in ${position.city}.`,
        });
      }
    }

    if (hiddenDishCount > 0) {
      relaxationHints.push({
        code: "FILTERED_BY_RESTRICTIONS",
        hidden_dish_count: hiddenDishCount,
        message:
          "Matching dishes were hidden because of your diet or allergen restrictions. Try a different cuisine.",
      });
    }

    if (filters.cuisine) {
      const count = safeCandidates.filter((row) =>
        matchesSearchFilters(
          row,
          { ...filters, cuisine: undefined },
          userLat,
          userLng,
        ),
      ).length;
      if (count > 0) {
        relaxationHints.push({ drop: "cuisine", would_return: count });
      }
    }

    if (filters.maxPriceInr !== undefined) {
      const withoutPrice = safeCandidates.filter((row) =>
        matchesSearchFilters(
          row,
          { ...filters, maxPriceInr: undefined },
          userLat,
          userLng,
        ),
      );
      if (withoutPrice.length > 0) {
        const cheapest = Math.min(...withoutPrice.map((row) => row.priceInr));
        const wouldReturn = withoutPrice.filter(
          (row) => row.priceInr <= cheapest,
        ).length;
        relaxationHints.push({
          raise_max_price_inr: cheapest,
          would_return: wouldReturn,
        });
      }
    }

    if (filters.maxEtaMin !== undefined) {
      const count = safeCandidates.filter((row) =>
        matchesSearchFilters(
          row,
          { ...filters, maxEtaMin: undefined },
          userLat,
          userLng,
        ),
      ).length;
      if (count > 0) {
        relaxationHints.push({ drop: "max_eta_min", would_return: count });
      }
    }

    if (filters.minSpice !== undefined || filters.maxSpice !== undefined) {
      const count = safeCandidates.filter((row) =>
        matchesSearchFilters(
          row,
          { ...filters, minSpice: undefined, maxSpice: undefined },
          userLat,
          userLng,
        ),
      ).length;
      if (count > 0) {
        relaxationHints.push({ drop: "spice", would_return: count });
      }
    }

    if (filters.minRating !== undefined) {
      const count = safeCandidates.filter((row) =>
        matchesSearchFilters(
          row,
          { ...filters, minRating: undefined },
          userLat,
          userLng,
        ),
      ).length;
      if (count > 0) {
        relaxationHints.push({ drop: "min_rating", would_return: count });
      }
    }

    if (queryText) {
      const count = safeCandidates.filter((row) =>
        matchesSearchFilters(
          row,
          { ...filters, query: undefined },
          userLat,
          userLng,
        ),
      ).length;
      if (count > 0) {
        relaxationHints.push({ drop: "query", would_return: count });
      }
    }
  }

  return {
    restaurants: paginated,
    hidden_dish_count: hiddenDishCount,
    relaxation_hints: relaxationHints,
  };
}

/**
 * @desc Fetches a single restaurant with sanitised description and computed ETA from the user's position.
 * @input profile - User profile; restaurantId - Dataset restaurant ID.
 * @response Public restaurant payload without description_raw.
 */
async function getRestaurant(profile: UserProfileRecord, restaurantId: string) {
  const [restaurant] = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      priceBand: restaurants.priceBand,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
      description: restaurants.description,
    })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);

  if (!restaurant) {
    throw new AppError(
      "NOT_FOUND",
      `Restaurant ${restaurantId} was not found.`,
      { hint: "Use search_restaurants to get valid restaurant IDs." },
    );
  }

  const [prepSummary] = await db
    .select({
      minPrep: sql<number>`COALESCE(MIN(${dishes.prepTimeMin}), 0)`,
    })
    .from(dishes)
    .where(eq(dishes.restaurantId, restaurantId));

  const fallbackCentroid = CITY_CENTROIDS[restaurant.city];
  const userPos =
    profile.lat !== null && profile.lng !== null
      ? { lat: profile.lat, lng: profile.lng }
      : profile.city
        ? (CITY_CENTROIDS[guardrailService.normalizeCity(profile.city).city] ??
          fallbackCentroid)
        : fallbackCentroid;

  const distanceKm = userPos
    ? haversineKm(userPos.lat, userPos.lng, restaurant.lat, restaurant.lng)
    : 0;

  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    rating: Number(restaurant.rating),
    price_band: restaurant.priceBand,
    is_open: restaurant.isOpen,
    open_hours: restaurant.openHours,
    description: sanitiseOutputText(restaurant.description ?? ""),
    distance_km: distanceKm,
    eta_min: computeEtaMin(Number(prepSummary?.minPrep ?? 0), distanceKm),
  };
}

/**
 * @desc Returns a restaurant's menu filtered by the user's diet, allergens, and optional query params.
 * @input profile - User profile; restaurantId - Dataset restaurant ID; filters - Optional menu filters.
 * @response Sanitised restaurant header, allowed dishes, and hidden dish count.
 */
async function getMenu(
  profile: UserProfileRecord,
  restaurantId: string,
  filters: MenuFilters = {},
) {
  const restaurant = await getRestaurant(profile, restaurantId);
  const constraints = guardrailService.mergeConstraints(
    { diet: profile.diet, allergens: profile.allergens },
    { vegOnly: filters.vegOnly, avoidAllergens: filters.avoidAllergens },
  );

  const allDishes = await db
    .select({
      id: dishes.id,
      name: dishes.name,
      vegType: dishes.vegType,
      jainFriendly: dishes.jainFriendly,
      spiceLevel: dishes.spiceLevel,
      allergens: dishes.allergens,
      priceInr: dishes.priceInr,
      prepTimeMin: dishes.prepTimeMin,
      rating: dishes.rating,
    })
    .from(dishes)
    .where(eq(dishes.restaurantId, restaurantId));

  let hiddenDishCount = 0;
  const hiddenDishes: { name: string; reason: string }[] = [];
  const visibleDishes = [];

  for (const dish of allDishes) {
    if (
      filters.maxPriceInr !== undefined &&
      dish.priceInr > filters.maxPriceInr
    ) {
      continue;
    }
    if (filters.minSpice !== undefined && dish.spiceLevel < filters.minSpice) {
      continue;
    }
    if (filters.maxSpice !== undefined && dish.spiceLevel > filters.maxSpice) {
      continue;
    }

    const check = guardrailService.evaluateDish(
      {
        id: dish.id,
        name: dish.name,
        vegType: dish.vegType as VegType,
        jainFriendly: dish.jainFriendly,
        allergens: dish.allergens,
      },
      constraints,
    );

    if (!check.ok) {
      hiddenDishCount += 1;
      hiddenDishes.push({ name: dish.name, reason: check.message });
      continue;
    }

    visibleDishes.push({
      id: dish.id,
      name: dish.name,
      price_inr: dish.priceInr,
      veg_type: dish.vegType as VegType,
      jain_friendly: dish.jainFriendly,
      spice_level: dish.spiceLevel,
      allergens: dish.allergens ?? [],
      prep_time_min: dish.prepTimeMin,
      rating: Number(dish.rating),
      eta_min: computeEtaMin(dish.prepTimeMin, restaurant.distance_km),
    });
  }

  visibleDishes.sort((a, b) => {
    if (a.price_inr !== b.price_inr) {
      return a.price_inr - b.price_inr;
    }
    return a.id.localeCompare(b.id);
  });

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      cuisine: restaurant.cuisine,
      rating: restaurant.rating,
      is_open: restaurant.is_open,
      open_hours: restaurant.open_hours,
      description: restaurant.description,
      eta_min: restaurant.eta_min,
    },
    dishes: visibleDishes,
    hidden_dish_count: hiddenDishCount,
    hidden_dishes: hiddenDishes,
  };
}

export const catalogService = {
  searchRestaurants,
  getRestaurant,
  getMenu,
  haversineKm,
  computeTravelMin,
  computeEtaMin,
  resolveUserPosition,
};
