import { and, eq } from "drizzle-orm";
import { AppError, CITY_CENTROIDS, type VegType } from "@twiggy/shared";
import { db } from "../db/index.js";
import { cartItems, carts, dishes, restaurants } from "../db/schema.js";
import type { UserProfileRecord } from "./auth.service.js";
import { catalogService } from "./catalog.service.js";
import { emitEvent } from "./event-bus.service.js";
import { guardrailService } from "./guardrail.service.js";

export type CartWarning = "OUT_OF_AREA" | "ALLERGEN_UNMODELLED";

export interface CartResponse {
  restaurant: {
    id: string;
    name: string;
    city: string;
    is_open: boolean;
  } | null;
  items: Array<{
    dish_id: string;
    name: string;
    unit_price_inr: number;
    quantity: number;
    line_total_inr: number;
    spice_level: number;
    veg_type: VegType;
    jain_friendly: boolean;
    allergens: string[];
    prep_time_min: number;
  }>;
  subtotal_inr: number;
  total_inr: number;
  eta_minutes: number;
  budget_inr: number;
  over_default_budget: boolean;
  warnings: CartWarning[];
}

export interface AddToCartInput {
  dish_id: string;
  quantity?: number;
  mode?: "add" | "set";
  replace_cart?: boolean;
  avoid_allergens?: string[] | undefined;
}

/**
 * @desc Returns an empty cart structure bound to the user's default budget and optional warnings.
 * @input profile - User profile; warnings - Warning codes if applicable.
 * @response Empty CartResponse payload.
 */
function buildEmptyCart(
  profile: UserProfileRecord,
  warnings: CartWarning[] = [],
): CartResponse {
  return {
    restaurant: null,
    items: [],
    subtotal_inr: 0,
    total_inr: 0,
    eta_minutes: 0,
    budget_inr: profile.defaultBudgetInr,
    over_default_budget: false,
    warnings,
  };
}

/**
 * @desc Computes cart delivery ETA using the longest item prep time plus travel minutes.
 * @input profile - User profile; restaurant - Restaurant coordinates and city; maxPrepMin - Longest prep time.
 * @response ETA in minutes.
 */
function computeCartEta(
  profile: UserProfileRecord,
  restaurant: { city: string; lat: number; lng: number },
  maxPrepMin: number,
): number {
  const fallback = CITY_CENTROIDS[restaurant.city];
  const userPos =
    profile.lat !== null && profile.lng !== null
      ? { lat: profile.lat, lng: profile.lng }
      : profile.city
        ? (CITY_CENTROIDS[guardrailService.normalizeCity(profile.city).city] ??
          fallback)
        : fallback;

  const distanceKm = userPos
    ? catalogService.haversineKm(
        userPos.lat,
        userPos.lng,
        restaurant.lat,
        restaurant.lng,
      )
    : 0;
  return catalogService.computeEtaMin(maxPrepMin, distanceKm);
}

/**
 * @desc Rebuilds a user's live cart from current catalogue prices, open status, and guardrail warnings.
 * @input userId - Owner UUID; profile - User profile; avoidAllergens - Optional per-request allergen extras.
 * @response Live CartResponse (empty structure if no active items exist).
 */
async function getCart(
  userId: string,
  profile: UserProfileRecord,
  avoidAllergens: string[] = [],
): Promise<CartResponse> {
  const constraints = guardrailService.mergeConstraints(
    { diet: profile.diet, allergens: profile.allergens },
    { avoidAllergens },
  );
  const baseWarnings: CartWarning[] =
    constraints.unmodelledAllergens.length > 0 ? ["ALLERGEN_UNMODELLED"] : [];

  const [cartRow] = await db
    .select({
      id: carts.id,
      restaurantId: carts.restaurantId,
    })
    .from(carts)
    .where(eq(carts.userId, userId))
    .limit(1);

  if (!cartRow || !cartRow.restaurantId) {
    return buildEmptyCart(profile, baseWarnings);
  }

  const rows = await db
    .select({
      quantity: cartItems.quantity,
      dishId: dishes.id,
      dishName: dishes.name,
      priceInr: dishes.priceInr,
      spiceLevel: dishes.spiceLevel,
      vegType: dishes.vegType,
      jainFriendly: dishes.jainFriendly,
      allergens: dishes.allergens,
      prepTimeMin: dishes.prepTimeMin,
      restaurantId: restaurants.id,
      restaurantName: restaurants.name,
      restaurantCity: restaurants.city,
      restaurantLat: restaurants.lat,
      restaurantLng: restaurants.lng,
      restaurantIsOpen: restaurants.isOpen,
    })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(eq(cartItems.cartId, cartRow.id));

  if (rows.length === 0) {
    return buildEmptyCart(profile, baseWarnings);
  }

  const items = rows
    .map((row) => ({
      dish_id: row.dishId,
      name: row.dishName,
      unit_price_inr: row.priceInr,
      quantity: row.quantity,
      line_total_inr: row.priceInr * row.quantity,
      spice_level: row.spiceLevel,
      veg_type: row.vegType as VegType,
      jain_friendly: row.jainFriendly,
      allergens: row.allergens ?? [],
      prep_time_min: row.prepTimeMin,
    }))
    .sort((a, b) => a.dish_id.localeCompare(b.dish_id));

  const subtotalInr = items.reduce((sum, item) => sum + item.line_total_inr, 0);
  const maxPrepMin = Math.max(...items.map((item) => item.prep_time_min));
  const first = rows[0]!;
  const warnings: CartWarning[] = [...baseWarnings];

  if (profile.city) {
    const normalizedUserCity = guardrailService.normalizeCity(
      profile.city,
    ).city;
    if (
      normalizedUserCity.toLowerCase() !== first.restaurantCity.toLowerCase()
    ) {
      warnings.push("OUT_OF_AREA");
    }
  }

  return {
    restaurant: {
      id: first.restaurantId,
      name: first.restaurantName,
      city: first.restaurantCity,
      is_open: first.restaurantIsOpen,
    },
    items,
    subtotal_inr: subtotalInr,
    total_inr: subtotalInr,
    eta_minutes: computeCartEta(
      profile,
      {
        city: first.restaurantCity,
        lat: first.restaurantLat,
        lng: first.restaurantLng,
      },
      maxPrepMin,
    ),
    budget_inr: profile.defaultBudgetInr,
    over_default_budget: subtotalInr > profile.defaultBudgetInr,
    warnings,
  };
}

/**
 * @desc Validates and mutates a cart item inside a row-locked transaction, enforcing open status and guardrails.
 * @input userId - Owner UUID; profile - User profile; input - Dish mutation payload.
 * @response Updated live CartResponse.
 */
async function addOrUpdateItem(
  userId: string,
  profile: UserProfileRecord,
  input: AddToCartInput,
): Promise<CartResponse> {
  const mode = input.mode ?? "add";
  const quantity = input.quantity ?? 1;
  const replaceCart = input.replace_cart ?? false;

  if (mode === "set" && quantity === 0) {
    return removeItem(userId, profile, input.dish_id);
  }

  if (quantity < 1 || quantity > 20) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Quantity must be between 1 and 20 per dish.",
      {
        hint: "Provide a quantity between 1 and 20, or mode='set' with quantity=0 to remove.",
      },
    );
  }

  const [dishRow] = await db
    .select({
      dishId: dishes.id,
      dishName: dishes.name,
      vegType: dishes.vegType,
      jainFriendly: dishes.jainFriendly,
      allergens: dishes.allergens,
      restaurantId: restaurants.id,
      restaurantName: restaurants.name,
      restaurantIsOpen: restaurants.isOpen,
    })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(eq(dishes.id, input.dish_id))
    .limit(1);

  if (!dishRow) {
    throw new AppError(
      "NOT_FOUND",
      `Dish ${input.dish_id} was not found.`,
      { hint: "Use search_restaurants or get_menu to obtain valid dish IDs." },
    );
  }

  if (!dishRow.restaurantIsOpen) {
    await emitEvent(db, {
      type: "guardrail.blocked",
      userId,
      entityType: "dish",
      entityId: dishRow.dishId,
      payload: {
        rule: "RESTAURANT_CLOSED",
        tool: "add_to_cart",
        dish_id: dishRow.dishId,
      },
    });
    guardrailService.assertRestaurantOpen({
      id: dishRow.restaurantId,
      name: dishRow.restaurantName,
      isOpen: dishRow.restaurantIsOpen,
    });
  }

  const constraints = guardrailService.mergeConstraints(
    { diet: profile.diet, allergens: profile.allergens },
    { avoidAllergens: input.avoid_allergens },
  );

  const check = guardrailService.evaluateDish(
    {
      id: dishRow.dishId,
      name: dishRow.dishName,
      vegType: dishRow.vegType as VegType,
      jainFriendly: dishRow.jainFriendly,
      allergens: dishRow.allergens,
    },
    constraints,
  );

  if (!check.ok) {
    await emitEvent(db, {
      type: "guardrail.blocked",
      userId,
      entityType: "dish",
      entityId: dishRow.dishId,
      payload: {
        rule: check.code,
        tool: "add_to_cart",
        dish_id: dishRow.dishId,
      },
    });
    throw new AppError(check.code, check.message, {
      hint: check.hint,
      details: {
        dish_id: dishRow.dishId,
        ...(check.matchedToken ? { allergen: check.matchedToken } : {}),
      },
    });
  }

  await db.transaction(async (tx) => {
    await tx
      .insert(carts)
      .values({ userId, restaurantId: null, updatedAt: new Date() })
      .onConflictDoNothing({ target: carts.userId });

    const [lockedCart] = await tx
      .select({ id: carts.id, restaurantId: carts.restaurantId })
      .from(carts)
      .where(eq(carts.userId, userId))
      .for("update");

    if (!lockedCart) {
      throw new AppError("INTERNAL_ERROR", "Cart could not be locked.");
    }

    if (
      lockedCart.restaurantId &&
      lockedCart.restaurantId !== dishRow.restaurantId
    ) {
      if (!replaceCart) {
        throw new AppError(
          "CART_RESTAURANT_MISMATCH",
          "Your cart already contains items from another restaurant.",
          {
            hint: "Ask the user whether to replace the cart, then retry with replace_cart: true.",
          },
        );
      }
      await tx.delete(cartItems).where(eq(cartItems.cartId, lockedCart.id));
      await emitEvent(tx, {
        type: "cart.cleared",
        userId,
        entityType: "cart",
        entityId: lockedCart.id,
        payload: { reason: "replace_cart" },
      });
    }

    const [existingItem] = await tx
      .select({ quantity: cartItems.quantity })
      .from(cartItems)
      .where(
        and(
          eq(cartItems.cartId, lockedCart.id),
          eq(cartItems.dishId, dishRow.dishId),
        ),
      )
      .limit(1);

    const nextQuantity =
      mode === "add" ? (existingItem?.quantity ?? 0) + quantity : quantity;

    if (nextQuantity > 20) {
      throw new AppError(
        "VALIDATION_ERROR",
        `Quantity for ${dishRow.dishName} cannot exceed 20.`,
        { hint: "Set a quantity between 1 and 20." },
      );
    }

    if (existingItem) {
      await tx
        .update(cartItems)
        .set({ quantity: nextQuantity })
        .where(
          and(
            eq(cartItems.cartId, lockedCart.id),
            eq(cartItems.dishId, dishRow.dishId),
          ),
        );
    } else {
      await tx.insert(cartItems).values({
        cartId: lockedCart.id,
        dishId: dishRow.dishId,
        quantity: nextQuantity,
      });
    }

    await tx
      .update(carts)
      .set({ restaurantId: dishRow.restaurantId, updatedAt: new Date() })
      .where(eq(carts.id, lockedCart.id));

    await emitEvent(tx, {
      type: "cart.item_added",
      userId,
      entityType: "cart",
      entityId: lockedCart.id,
      payload: {
        dish_id: dishRow.dishId,
        quantity: nextQuantity,
        mode,
      },
    });
  });

  return getCart(userId, profile, input.avoid_allergens);
}

/**
 * @desc Removes a single dish line from the user's cart and clears restaurant_id when empty.
 * @input userId - Owner UUID; profile - User profile; dishId - Dish identifier to remove.
 * @response Updated live CartResponse.
 */
async function removeItem(
  userId: string,
  profile: UserProfileRecord,
  dishId: string,
): Promise<CartResponse> {
  await db.transaction(async (tx) => {
    const [lockedCart] = await tx
      .select({ id: carts.id })
      .from(carts)
      .where(eq(carts.userId, userId))
      .for("update");

    if (!lockedCart) {
      return;
    }

    const deleted = await tx
      .delete(cartItems)
      .where(
        and(eq(cartItems.cartId, lockedCart.id), eq(cartItems.dishId, dishId)),
      )
      .returning({ dishId: cartItems.dishId });

    if (deleted.length === 0) {
      return;
    }

    const remaining = await tx
      .select({ dishId: cartItems.dishId })
      .from(cartItems)
      .where(eq(cartItems.cartId, lockedCart.id))
      .limit(1);

    await tx
      .update(carts)
      .set({
        restaurantId: remaining.length === 0 ? null : undefined,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, lockedCart.id));

    await emitEvent(tx, {
      type: "cart.item_removed",
      userId,
      entityType: "cart",
      entityId: lockedCart.id,
      payload: { dish_id: dishId },
    });
  });

  return getCart(userId, profile);
}

/**
 * @desc Empties all items from the user's cart and resets its restaurant link.
 * @input userId - Owner UUID; profile - User profile.
 * @response Empty CartResponse.
 */
async function clearCart(
  userId: string,
  profile: UserProfileRecord,
): Promise<CartResponse> {
  await db.transaction(async (tx) => {
    const [lockedCart] = await tx
      .select({ id: carts.id })
      .from(carts)
      .where(eq(carts.userId, userId))
      .for("update");

    if (!lockedCart) {
      return;
    }

    await tx.delete(cartItems).where(eq(cartItems.cartId, lockedCart.id));
    await tx
      .update(carts)
      .set({ restaurantId: null, updatedAt: new Date() })
      .where(eq(carts.id, lockedCart.id));

    await emitEvent(tx, {
      type: "cart.cleared",
      userId,
      entityType: "cart",
      entityId: lockedCart.id,
      payload: { reason: "clear" },
    });
  });

  return getCart(userId, profile);
}

export const cartService = {
  getCart,
  addOrUpdateItem,
  removeItem,
  clearCart,
};
