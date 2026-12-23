import { Router, type Router as RouterType } from "express";
import { menuQuerySchema, restaurantSearchQuerySchema } from "@twiggy/shared";
import { requireAuth } from "../middleware/auth.js";
import { catalogService } from "../services/catalog.service.js";

/**
 * @desc Normalises comma-separated or repeated query string values into a string array.
 * @input value - Raw Express query parameter value.
 * @response Array of non-empty strings or undefined.
 */
function parseStringList(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const list = Array.isArray(value) ? value : [value];
  const tokens = list
    .flatMap((entry) => String(entry).split(","))
    .map((token) => token.trim())
    .filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

/**
 * @desc Parses query boolean strings cleanly for Zod validation.
 * @input value - Raw Express query parameter value.
 * @response Boolean or undefined when omitted.
 */
function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "true" || value === true || value === "1") {
    return true;
  }
  if (value === "false" || value === false || value === "0") {
    return false;
  }
  return undefined;
}

export const catalogRouter: RouterType = Router();

catalogRouter.get("/api/restaurants", requireAuth, async (req, res, next) => {
  try {
    const parsed = restaurantSearchQuerySchema.parse({
      ...req.query,
      veg: parseOptionalBoolean(req.query.veg),
      open_now: parseOptionalBoolean(req.query.open_now),
      avoid_allergens: parseStringList(req.query.avoid_allergens),
    });

    const result = await catalogService.searchRestaurants(req.profile!, {
      query: parsed.q,
      cuisine: parsed.cuisine,
      vegOnly: parsed.veg,
      maxPriceInr: parsed.max_price,
      minRating: parsed.min_rating,
      maxEtaMin: parsed.max_eta,
      minSpice: parsed.min_spice,
      maxSpice: parsed.max_spice,
      openNow: parsed.open_now,
      avoidAllergens: parsed.avoid_allergens,
      limit: parsed.limit,
      offset: parsed.offset,
    });

    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

catalogRouter.get(
  "/api/restaurants/:id",
  requireAuth,
  async (req, res, next) => {
    try {
      const result = await catalogService.getRestaurant(
        req.profile!,
        String(req.params.id),
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);

catalogRouter.get(
  "/api/restaurants/:id/menu",
  requireAuth,
  async (req, res, next) => {
    try {
      const parsed = menuQuerySchema.parse({
        ...req.query,
        veg: parseOptionalBoolean(req.query.veg),
        avoid_allergens: parseStringList(req.query.avoid_allergens),
      });

      const result = await catalogService.getMenu(
        req.profile!,
        String(req.params.id),
        {
          vegOnly: parsed.veg,
          maxPriceInr: parsed.max_price,
          minSpice: parsed.min_spice,
          maxSpice: parsed.max_spice,
          avoidAllergens: parsed.avoid_allergens,
        },
      );

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);
