export const DIET_PREFS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type DietPref = (typeof DIET_PREFS)[number];

export const VEG_TYPES = ["veg", "egg", "nonveg"] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const TOKEN_KINDS = ["session", "mcp", "eval"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

export const CUISINES = [
  "Biryani",
  "Chinese",
  "Desserts",
  "Healthy",
  "North Indian",
  "Seafood",
  "South Indian",
  "Street Food",
] as const;
export type Cuisine = (typeof CUISINES)[number];

export const ALLERGEN_TOKENS = [
  "dairy",
  "gluten",
  "soy",
  "peanut",
  "tree_nut",
  "egg",
  "shellfish",
] as const;
export type AllergenToken = (typeof ALLERGEN_TOKENS)[number];

export const WARNING_CODES = ["OUT_OF_AREA", "ALLERGEN_UNMODELLED"] as const;
export type WarningCode = (typeof WARNING_CODES)[number];

export const RECONFIRM_REASONS = ["HIGH_VALUE", "OVER_BUDGET"] as const;
export type ReconfirmReason = (typeof RECONFIRM_REASONS)[number];

export const CITY_CENTROIDS: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.968, lng: 77.5871 },
  Mumbai: { lat: 19.059, lng: 72.8782 },
  Delhi: { lat: 28.6225, lng: 77.2146 },
  Hyderabad: { lat: 17.3892, lng: 78.4804 },
  Chennai: { lat: 13.0689, lng: 80.2747 },
  Pune: { lat: 18.5116, lng: 73.8745 },
};

export const SUPPORTED_CITIES = Object.keys(CITY_CENTROIDS);

export const CITY_ALIASES: Record<string, string> = {
  bengaluru: "Bengaluru",
  bangalore: "Bengaluru",
  mumbai: "Mumbai",
  bombay: "Mumbai",
  delhi: "Delhi",
  "new delhi": "Delhi",
  hyderabad: "Hyderabad",
  chennai: "Chennai",
  madras: "Chennai",
  pune: "Pune",
};

export const ALLERGEN_ALIAS_MAP: Record<string, AllergenToken[]> = {
  dairy: ["dairy"],
  milk: ["dairy"],
  lactose: ["dairy"],
  gluten: ["gluten"],
  wheat: ["gluten"],
  soy: ["soy"],
  soya: ["soy"],
  peanut: ["peanut"],
  peanuts: ["peanut"],
  groundnut: ["peanut"],
  groundnuts: ["peanut"],
  tree_nut: ["tree_nut"],
  treenut: ["tree_nut"],
  "tree nut": ["tree_nut"],
  "tree nuts": ["tree_nut"],
  nut: ["peanut", "tree_nut"],
  nuts: ["peanut", "tree_nut"],
  egg: ["egg"],
  eggs: ["egg"],
  shellfish: ["shellfish"],
  prawn: ["shellfish"],
  prawns: ["shellfish"],
  shrimp: ["shellfish"],
  crab: ["shellfish"],
  seafood: ["shellfish"],
};

export const DIET_STRICTNESS_RANK: Record<DietPref, number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

export const SPICE_LABELS: Record<number, string> = {
  0: "none",
  1: "mild",
  2: "medium",
  3: "spicy",
  4: "hot",
  5: "extra hot",
};

export const TRAVEL_BASE_MIN = 3;
export const TRAVEL_MIN_PER_KM = 2;
export const DEFAULT_SIM_SPEED = 20;
export const DEFAULT_BUDGET_INR = 500;
export const HIGH_VALUE_THRESHOLD_INR = 2000;
export const CONFIRMATION_TTL_MINUTES = 10;
export const MAX_ITEM_QUANTITY = 20;

export const TOKEN_TTL_MS = {
  session: 7 * 24 * 60 * 60 * 1000,
  eval: 24 * 60 * 60 * 1000,
  mcp: null,
} as const;

export const CANCEL_ALLOWED_STATUSES: readonly OrderStatus[] = [
  "PLACED",
  "ACCEPTED",
];

/**
 * @desc Normalises a raw city name using supported Twiggy city aliases.
 * @input city - Raw city string provided by a user or eval profile.
 * @response Canonical city name when recognised, otherwise the trimmed input string.
 */
export function normaliseCity(city: string): string {
  const trimmed = city.trim();
  const mapped = CITY_ALIASES[trimmed.toLowerCase()];
  return mapped ?? trimmed;
}

/**
 * @desc Checks whether a city name is one of the six served Twiggy cities.
 * @input city - City string to check.
 * @response True if the city maps to a supported city centroid.
 */
export function isSupportedCity(city: string): boolean {
  const canonical = normaliseCity(city);
  return Object.prototype.hasOwnProperty.call(CITY_CENTROIDS, canonical);
}

/**
 * @desc Normalises user allergen strings onto the seven dataset allergen tokens.
 * @input rawAllergens - Array of allergen strings supplied in a profile or tool request.
 * @response Deduplicated canonical tokens plus any unmodelled allergen strings kept for best-effort matching.
 */
export function normaliseAllergens(rawAllergens: string[]): {
  allergens: string[];
  unmodelled: string[];
} {
  const allergenSet = new Set<string>();
  const unmodelledSet = new Set<string>();
  const knownTokens = new Set<string>(ALLERGEN_TOKENS);

  for (const item of rawAllergens) {
    const cleaned = item.trim().toLowerCase();
    if (!cleaned) continue;

    const mapped = ALLERGEN_ALIAS_MAP[cleaned];
    if (mapped) {
      for (const token of mapped) {
        allergenSet.add(token);
      }
      continue;
    }

    allergenSet.add(cleaned);
    if (!knownTokens.has(cleaned)) {
      unmodelledSet.add(cleaned);
    }
  }

  return {
    allergens: Array.from(allergenSet).sort(),
    unmodelled: Array.from(unmodelledSet).sort(),
  };
}
