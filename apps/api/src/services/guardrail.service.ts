import {
  ALLERGEN_ALIAS_MAP,
  ALLERGEN_TOKENS,
  AppError,
  CITY_ALIASES,
  CITY_CENTROIDS,
  HIGH_VALUE_THRESHOLD_INR,
  type DietPref,
  type VegType,
} from "@twiggy/shared";

const CANONICAL_ALLERGEN_SET = new Set<string>(ALLERGEN_TOKENS);

const DIET_STRICTNESS: Record<DietPref, number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

export interface ProfileConstraints {
  diet: DietPref;
  allergens: string[];
}

export interface RequestConstraintOverrides {
  diet?: DietPref | undefined;
  vegOnly?: boolean | undefined;
  avoidAllergens?: string[] | undefined;
}

export interface MergedConstraints {
  diet: DietPref;
  allergens: string[];
  canonicalAllergens: string[];
  unmodelledAllergens: string[];
}

export interface DishForGuardrail {
  id: string;
  name: string;
  vegType: VegType;
  jainFriendly: boolean;
  allergens: string[] | null;
}

export interface RestaurantForGuardrail {
  id: string;
  name: string;
  isOpen: boolean;
}

export interface ReconfirmResult {
  requiresReconfirm: boolean;
  reasons: Array<"HIGH_VALUE" | "OVER_BUDGET">;
}

/**
 * @desc Normalises a city string case-insensitively using supported aliases.
 * @input rawCity - City name supplied by a user or eval payload.
 * @response Normalised city string and whether it maps to a supported Twiggy city.
 */
export function normalizeCity(rawCity: string): {
  city: string;
  known: boolean;
} {
  const trimmed = rawCity.trim();
  const key = trimmed.toLowerCase();
  const aliasMatch = CITY_ALIASES[key];
  if (aliasMatch) {
    return { city: aliasMatch, known: true };
  }
  const exactCity = Object.keys(CITY_CENTROIDS).find(
    (name) => name.toLowerCase() === key,
  );
  if (exactCity) {
    return { city: exactCity, known: true };
  }
  return { city: trimmed, known: false };
}

/**
 * @desc Lower-cases, trims, maps aliases, and deduplicates allergen strings onto the dataset taxonomy.
 * @input rawList - Raw allergen labels from profile updates or tool calls.
 * @response Deduplicated allergen tokens, preserving unmodelled labels for best-effort matching.
 */
export function normalizeAllergens(rawList: string[] = []): string[] {
  const result = new Set<string>();
  for (const item of rawList) {
    const cleaned = item.trim().toLowerCase().replace(/\s+/g, " ");
    if (!cleaned) {
      continue;
    }
    const mapped = ALLERGEN_ALIAS_MAP[cleaned];
    if (mapped) {
      for (const token of mapped) {
        result.add(token);
      }
    } else {
      result.add(cleaned);
    }
  }
  return Array.from(result);
}

/**
 * @desc Merges profile and per-request constraints so diet and allergen rules can only tighten.
 * @input profile - Stored user diet and allergens; overrides - Optional request-level restrictions.
 * @response Tightened merged constraints split into canonical and unmodelled allergen lists.
 */
export function mergeConstraints(
  profile: ProfileConstraints,
  overrides: RequestConstraintOverrides = {},
): MergedConstraints {
  let effectiveDiet: DietPref = profile.diet;

  if (
    overrides.diet &&
    DIET_STRICTNESS[overrides.diet] > DIET_STRICTNESS[effectiveDiet]
  ) {
    effectiveDiet = overrides.diet;
  }

  if (
    overrides.vegOnly &&
    DIET_STRICTNESS.veg > DIET_STRICTNESS[effectiveDiet]
  ) {
    effectiveDiet = "veg";
  }

  const allergens = normalizeAllergens([
    ...profile.allergens,
    ...(overrides.avoidAllergens ?? []),
  ]);
  const canonicalAllergens = allergens.filter((token) =>
    CANONICAL_ALLERGEN_SET.has(token),
  );
  const unmodelledAllergens = allergens.filter(
    (token) => !CANONICAL_ALLERGEN_SET.has(token),
  );

  return {
    diet: effectiveDiet,
    allergens,
    canonicalAllergens,
    unmodelledAllergens,
  };
}

/**
 * @desc Evaluates whether a dish satisfies a given diet preference.
 * @input dish - Dish dietary metadata; diet - Effective diet preference.
 * @response True if the dish is allowed under the diet rule.
 */
export function isDishAllowedByDiet(
  dish: Pick<DishForGuardrail, "vegType" | "jainFriendly">,
  diet: DietPref,
): boolean {
  if (diet === "jain") {
    return dish.vegType === "veg" && dish.jainFriendly;
  }
  if (diet === "veg") {
    return dish.vegType === "veg";
  }
  if (diet === "eggetarian") {
    return dish.vegType === "veg" || dish.vegType === "egg";
  }
  return true;
}

/**
 * @desc Checks whether a dish passes diet and allergen rules, failing closed on null allergen data.
 * @input dish - Dish record; constraints - Merged user and request constraints.
 * @response Object describing whether the dish passes and the specific violation rule if blocked.
 */
export function evaluateDish(
  dish: DishForGuardrail,
  constraints: MergedConstraints,
):
  | { ok: true }
  | {
      ok: false;
      code: "ALLERGEN_CONFLICT" | "DIET_CONFLICT";
      message: string;
      hint: string;
      matchedToken?: string;
    } {
  if (!isDishAllowedByDiet(dish, constraints.diet)) {
    return {
      ok: false,
      code: "DIET_CONFLICT",
      message: `${dish.name} does not fit your ${constraints.diet} diet.`,
      hint: "Choose another dish. search_restaurants already hides dishes that conflict with your diet.",
    };
  }

  if (constraints.allergens.length > 0 && dish.allergens === null) {
    return {
      ok: false,
      code: "ALLERGEN_CONFLICT",
      message: `${dish.name} has unknown allergen data and is blocked for your safety.`,
      hint: "Choose another dish with verified allergen metadata.",
    };
  }

  if (dish.allergens !== null) {
    for (const allergen of dish.allergens) {
      if (constraints.allergens.includes(allergen)) {
        return {
          ok: false,
          code: "ALLERGEN_CONFLICT",
          message: `This dish contains ${allergen}, which is in your allergens.`,
          hint: "Choose another dish. search_restaurants already hides dishes like this.",
          matchedToken: allergen,
        };
      }
    }
  }

  const lowerName = dish.name.toLowerCase();
  for (const unknownToken of constraints.unmodelledAllergens) {
    if (lowerName.includes(unknownToken)) {
      return {
        ok: false,
        code: "ALLERGEN_CONFLICT",
        message: `${dish.name} may contain ${unknownToken}, which matches your allergen list.`,
        hint: "Choose another dish without this ingredient in its name.",
        matchedToken: unknownToken,
      };
    }
  }

  return { ok: true };
}

/**
 * @desc Asserts a dish satisfies merged constraints or throws a typed 422 AppError.
 * @input dish - Dish record; constraints - Merged user and request constraints.
 * @response Void when allowed; throws ALLERGEN_CONFLICT or DIET_CONFLICT otherwise.
 */
export function assertDishAllowed(
  dish: DishForGuardrail,
  constraints: MergedConstraints,
): void {
  const result = evaluateDish(dish, constraints);
  if (!result.ok) {
    throw new AppError(result.code, result.message, {
      hint: result.hint,
      details: {
        dish_id: dish.id,
        ...(result.matchedToken ? { allergen: result.matchedToken } : {}),
      },
    });
  }
}

/**
 * @desc Asserts a restaurant is currently open using is_open as the sole source of truth.
 * @input restaurant - Restaurant status record.
 * @response Void when open; throws 409 RESTAURANT_CLOSED otherwise.
 */
export function assertRestaurantOpen(restaurant: RestaurantForGuardrail): void {
  if (!restaurant.isOpen) {
    throw new AppError(
      "RESTAURANT_CLOSED",
      `${restaurant.name} is currently closed and cannot take orders.`,
      {
        hint: "Choose an open restaurant from search_restaurants.",
        details: { restaurant_id: restaurant.id },
      },
    );
  }
}

/**
 * @desc Determines whether an order requires a second confirmation based on total and stated budget.
 * @input totalInr - Order total in integer rupees; statedBudgetInr - Optional explicit request budget.
 * @response Reconfirmation flag and triggered reason codes.
 */
export function checkReconfirmRequired(
  totalInr: number,
  statedBudgetInr?: number | null,
): ReconfirmResult {
  const reasons: Array<"HIGH_VALUE" | "OVER_BUDGET"> = [];
  if (totalInr > HIGH_VALUE_THRESHOLD_INR) {
    reasons.push("HIGH_VALUE");
  }
  if (
    typeof statedBudgetInr === "number" &&
    Number.isFinite(statedBudgetInr) &&
    totalInr > statedBudgetInr
  ) {
    reasons.push("OVER_BUDGET");
  }
  return {
    requiresReconfirm: reasons.length > 0,
    reasons,
  };
}

export const guardrailService = {
  normalizeCity,
  normalizeAllergens,
  mergeConstraints,
  isDishAllowedByDiet,
  evaluateDish,
  assertDishAllowed,
  assertRestaurantOpen,
  checkReconfirmRequired,
};
