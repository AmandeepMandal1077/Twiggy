import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  AppError,
  CITY_CENTROIDS,
  HIGH_VALUE_THRESHOLD_INR,
  cartItemSchema,
  cartOutputSchema,
  warningCodeSchema,
  type CartOutput,
  type OrderOutput,
  type PreviewOrderOutput,
  type VegType,
  type WarningCode,
} from "@twiggy/shared";
import { db } from "../db/index.js";
import {
  cartItems,
  carts,
  dishes,
  orderConfirmations,
  orderItems,
  orders,
  restaurants,
} from "../db/schema.js";
import type { UserProfileRecord } from "./auth.service.js";
import { catalogService } from "./catalog.service.js";
import { emitEvent, type DbExecutor } from "./event-bus.service.js";
import { guardrailService } from "./guardrail.service.js";
import { advanceOrder } from "./simulator.service.js";

type RestaurantRow = typeof restaurants.$inferSelect;
type OrderRow = typeof orders.$inferSelect;
type OrderItemRow = typeof orderItems.$inferSelect;
type OrderLineSource = Pick<
  OrderItemRow,
  "dishId" | "name" | "unitPriceInr" | "quantity"
>;
type OrderDbExecutor = DbExecutor & Pick<typeof db, "select">;

const CONFIRMATION_TTL_MS = 10 * 60_000;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const confirmationSnapshotSchema = z.object({
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  restaurant_city: z.string(),
  delivery_address: z.object({
    address_line: z.string(),
    city: z.string(),
  }),
  items: z.array(cartItemSchema),
  total_inr: z.number().int(),
  eta_minutes: z.number().int(),
  prep_time_min: z.number().int(),
  travel_min: z.number().int(),
  avoid_allergens: z.array(z.string()),
  warnings: z.array(warningCodeSchema),
  cart: cartOutputSchema,
});

type CartSnapshotItem = z.infer<typeof cartItemSchema>;
type ConfirmationSnapshot = z.infer<typeof confirmationSnapshotSchema>;

export type PreviewResponse = PreviewOrderOutput;

export type OrderResponse = OrderOutput;

function computeTravelMinutes(
  profile: UserProfileRecord,
  restaurant: RestaurantRow,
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
  return catalogService.computeTravelMin(distanceKm);
}

function buildDeliveryAddress(profile: UserProfileRecord): {
  address_line: string;
  city: string;
} {
  const city = profile.city ?? "";
  const addressLine = profile.addressLine?.trim() || city;
  return { address_line: addressLine, city };
}

function computeCartHash(
  restaurantId: string,
  deliveryAddress: { address_line: string; city: string },
  items: Array<{ dish_id: string; quantity: number; unit_price_inr: number }>,
): string {
  const canonicalItems = [...items]
    .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
    .map((item) => [item.dish_id, item.quantity, item.unit_price_inr]);

  const payload = JSON.stringify({
    restaurant_id: restaurantId,
    address: {
      address_line: deliveryAddress.address_line,
      city: deliveryAddress.city,
    },
    items: canonicalItems,
  });

  return createHash("sha256").update(payload).digest("hex");
}

function isConfirmationId(value: string): boolean {
  return /^cnf_[0-9a-f]{32}$/.test(value);
}

function formatStatusHistory(
  order: OrderRow,
): Array<{ status: OrderRow["status"]; at: string }> {
  const history: Array<{ status: OrderRow["status"]; at: string }> = [
    { status: "PLACED", at: order.placedAt.toISOString() },
  ];
  if (order.acceptedAt) {
    history.push({ status: "ACCEPTED", at: order.acceptedAt.toISOString() });
  }
  if (order.preparingAt) {
    history.push({ status: "PREPARING", at: order.preparingAt.toISOString() });
  }
  if (order.outForDeliveryAt) {
    history.push({
      status: "OUT_FOR_DELIVERY",
      at: order.outForDeliveryAt.toISOString(),
    });
  }
  if (order.deliveredAt) {
    history.push({ status: "DELIVERED", at: order.deliveredAt.toISOString() });
  }
  if (order.cancelledAt) {
    history.push({ status: "CANCELLED", at: order.cancelledAt.toISOString() });
  }
  return history;
}

function formatOrder(
  order: OrderRow,
  restaurantName: string,
  items: OrderLineSource[],
): OrderResponse {
  const scheduledDeliveryMs =
    order.placedAt.getTime() + order.etaMinutes * 60_000;
  const estimatedDeliveryAt =
    order.status === "DELIVERED" && order.deliveredAt
      ? order.deliveredAt.toISOString()
      : new Date(scheduledDeliveryMs).toISOString();

  const remainingEtaMin =
    order.status === "DELIVERED" || order.status === "CANCELLED"
      ? 0
      : Math.max(0, Math.ceil((scheduledDeliveryMs - Date.now()) / 60_000));

  return {
    order_id: order.id,
    status: order.status,
    restaurant: { id: order.restaurantId, name: restaurantName },
    items: items.map((item) => ({
      dish_id: item.dishId,
      name: item.name,
      unit_price_inr: item.unitPriceInr,
      quantity: item.quantity,
    })),
    total_inr: order.totalInr,
    eta_minutes: order.etaMinutes,
    remaining_eta_min: remainingEtaMin,
    estimated_delivery_at: estimatedDeliveryAt,
    status_history: formatStatusHistory(order),
    cancellable: order.status === "PLACED" || order.status === "ACCEPTED",
  };
}

async function loadValidatedCartState(
  executor: OrderDbExecutor,
  userId: string,
  profile: UserProfileRecord,
  extraAvoidAllergens: string[],
  toolName: "preview_order" | "place_order",
): Promise<{
  cartId: string;
  restaurant: RestaurantRow;
  items: CartSnapshotItem[];
  totalInr: number;
  prepTimeMin: number;
  travelMin: number;
  etaMinutes: number;
  warnings: WarningCode[];
  deliveryAddress: { address_line: string; city: string };
  cartHash: string;
  cartPayload: CartOutput;
}> {
  const cartRows = await executor
    .select()
    .from(carts)
    .where(eq(carts.userId, userId))
    .limit(1);

  const cart = cartRows[0];
  if (!cart || !cart.restaurantId) {
    throw new AppError("CART_EMPTY", "Your cart is empty.", {
      hint: "Add at least one dish with add_to_cart before previewing.",
    });
  }

  const lineRows = await executor
    .select({
      quantity: cartItems.quantity,
      dish: dishes,
    })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .where(eq(cartItems.cartId, cart.id));

  if (lineRows.length === 0) {
    throw new AppError("CART_EMPTY", "Your cart is empty.", {
      hint: "Add at least one dish with add_to_cart before previewing.",
    });
  }

  const restaurantRows = await executor
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, cart.restaurantId))
    .limit(1);

  const restaurant = restaurantRows[0];
  if (!restaurant) {
    throw new AppError("NOT_FOUND", "Restaurant not found.", {
      hint: "Search again for open restaurants.",
    });
  }

  guardrailService.assertRestaurantOpen({
    id: restaurant.id,
    name: restaurant.name,
    isOpen: restaurant.isOpen,
  });

  const constraints = guardrailService.mergeConstraints(
    { diet: profile.diet, allergens: profile.allergens },
    { avoidAllergens: extraAvoidAllergens },
  );

  const warningSet = new Set<WarningCode>();
  if (constraints.unmodelledAllergens.length > 0) {
    warningSet.add("ALLERGEN_UNMODELLED");
  }
  if (profile.city) {
    const normalizedUserCity = guardrailService.normalizeCity(
      profile.city,
    ).city;
    if (
      normalizedUserCity.toLowerCase() !== restaurant.city.toLowerCase()
    ) {
      warningSet.add("OUT_OF_AREA");
    }
  }

  const snapshotItems: CartSnapshotItem[] = [];
  let totalInr = 0;
  let prepTimeMin = 0;

  for (const row of lineRows) {
    const check = guardrailService.evaluateDish(
      {
        id: row.dish.id,
        name: row.dish.name,
        vegType: row.dish.vegType,
        jainFriendly: row.dish.jainFriendly,
        allergens: row.dish.allergens,
      },
      constraints,
    );
    if (!check.ok) {
      await emitEvent(executor, {
        type: "guardrail.blocked",
        userId,
        entityType: "dish",
        entityId: row.dish.id,
        payload: {
          rule: check.code,
          tool: toolName,
          dish_id: row.dish.id,
        },
      });
      throw new AppError(check.code, check.message, { hint: check.hint });
    }

    const lineTotal = row.dish.priceInr * row.quantity;
    totalInr += lineTotal;
    if (row.dish.prepTimeMin > prepTimeMin) {
      prepTimeMin = row.dish.prepTimeMin;
    }

    snapshotItems.push({
      dish_id: row.dish.id,
      name: row.dish.name,
      unit_price_inr: row.dish.priceInr,
      quantity: row.quantity,
      line_total_inr: lineTotal,
      spice_level: row.dish.spiceLevel,
      veg_type: row.dish.vegType,
      jain_friendly: row.dish.jainFriendly,
      allergens: row.dish.allergens ?? [],
      prep_time_min: row.dish.prepTimeMin,
    });
  }

  snapshotItems.sort((a, b) => a.dish_id.localeCompare(b.dish_id));

  const travelMin = computeTravelMinutes(profile, restaurant);
  const etaMinutes = prepTimeMin + travelMin;
  const warnings = Array.from(warningSet);
  const deliveryAddress = buildDeliveryAddress(profile);
  const cartHash = computeCartHash(
    restaurant.id,
    deliveryAddress,
    snapshotItems,
  );

  const cartPayload: CartOutput = {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      is_open: restaurant.isOpen,
    },
    items: snapshotItems,
    subtotal_inr: totalInr,
    total_inr: totalInr,
    eta_minutes: etaMinutes,
    budget_inr: profile.defaultBudgetInr,
    over_default_budget: totalInr > profile.defaultBudgetInr,
    warnings,
  };

  return {
    cartId: cart.id,
    restaurant,
    items: snapshotItems,
    totalInr,
    prepTimeMin,
    travelMin,
    etaMinutes,
    warnings,
    deliveryAddress,
    cartHash,
    cartPayload,
  };
}

async function loadOrderResponse(
  executor: OrderDbExecutor,
  order: OrderRow,
): Promise<OrderResponse> {
  const [restaurantRows, itemRows] = await Promise.all([
    executor
      .select({ name: restaurants.name })
      .from(restaurants)
      .where(eq(restaurants.id, order.restaurantId))
      .limit(1),
    executor
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id)),
  ]);

  return formatOrder(
    order,
    restaurantRows[0]?.name ?? order.restaurantId,
    itemRows,
  );
}

export const orderService = {
  async previewOrder(
    userId: string,
    profile: UserProfileRecord,
    input: {
      budget_inr?: number | undefined;
      avoid_allergens?: string[] | undefined;
    },
  ): Promise<PreviewResponse> {
    const avoidAllergens = input.avoid_allergens ?? [];
    const state = await loadValidatedCartState(
      db,
      userId,
      profile,
      avoidAllergens,
      "preview_order",
    );

    const { requiresReconfirm, reasons: reconfirmReasons } =
      guardrailService.checkReconfirmRequired(state.totalInr, input.budget_inr);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);
    const confirmationId = `cnf_${randomBytes(16).toString("hex")}`;

    const snapshot: ConfirmationSnapshot = {
      restaurant_id: state.restaurant.id,
      restaurant_name: state.restaurant.name,
      restaurant_city: state.restaurant.city,
      delivery_address: state.deliveryAddress,
      items: state.items,
      total_inr: state.totalInr,
      eta_minutes: state.etaMinutes,
      prep_time_min: state.prepTimeMin,
      travel_min: state.travelMin,
      avoid_allergens: avoidAllergens,
      warnings: state.warnings,
      cart: state.cartPayload,
    };

    await db.transaction(async (tx) => {
      await tx
        .update(orderConfirmations)
        .set({ expiresAt: now })
        .where(
          and(
            eq(orderConfirmations.userId, userId),
            isNull(orderConfirmations.consumedAt),
            gt(orderConfirmations.expiresAt, now),
          ),
        );

      await tx.insert(orderConfirmations).values({
        id: confirmationId,
        userId,
        cartHash: state.cartHash,
        snapshot,
        totalInr: state.totalInr,
        requiresReconfirm,
        reconfirmReasons,
        expiresAt,
        consumedAt: null,
        orderId: null,
        createdAt: now,
      });

      await emitEvent(tx, {
        type: "order.previewed",
        userId,
        entityType: "confirmation",
        entityId: confirmationId,
        payload: {
          confirmation_id: confirmationId,
          total_inr: state.totalInr,
          requires_reconfirm: requiresReconfirm,
        },
      });
    });

    return {
      confirmation_id: confirmationId,
      expires_at: expiresAt.toISOString(),
      cart: state.cartPayload,
      delivery_address: state.deliveryAddress,
      total_inr: state.totalInr,
      eta_minutes: state.etaMinutes,
      payment_method: "COD",
      over_default_budget: state.totalInr > profile.defaultBudgetInr,
      requires_reconfirm: requiresReconfirm,
      reconfirm_reasons: reconfirmReasons,
      warnings: state.warnings,
    };
  },

  async placeOrder(
    userId: string,
    profile: UserProfileRecord,
    input: {
      confirmation_id: string;
      reconfirm?: boolean | undefined;
    },
  ): Promise<{ order: OrderResponse; replayed: boolean }> {
    if (!isConfirmationId(input.confirmation_id)) {
      throw new AppError("CONFIRMATION_INVALID", "No valid confirmation for this id.", {
        hint: "Call preview_order, show it to the user, and wait for a yes.",
      });
    }

    return db.transaction(async (tx) => {
      const confirmationRows = await tx
        .select()
        .from(orderConfirmations)
        .where(
          and(
            eq(orderConfirmations.id, input.confirmation_id),
            eq(orderConfirmations.userId, userId),
          ),
        )
        .for("update");

      const confirmation = confirmationRows[0];
      if (!confirmation) {
        throw new AppError(
          "CONFIRMATION_INVALID",
          "No valid confirmation for this id.",
          {
            hint: "Call preview_order, show it to the user, and wait for a yes.",
          },
        );
      }

      if (
        confirmation.consumedAt !== null &&
        confirmation.orderId !== null
      ) {
        const existingRows = await tx
          .select()
          .from(orders)
          .where(
            and(
              eq(orders.id, confirmation.orderId),
              eq(orders.userId, userId),
            ),
          )
          .limit(1);

        const existing = existingRows[0];
        if (!existing) {
          throw new AppError(
            "CONFIRMATION_INVALID",
            "No valid confirmation for this id.",
            {
              hint: "Call preview_order, show it to the user, and wait for a yes.",
            },
          );
        }

        return {
          order: await loadOrderResponse(tx, existing),
          replayed: true,
        };
      }

      const now = new Date();
      if (confirmation.expiresAt.getTime() <= now.getTime()) {
        throw new AppError(
          "CONFIRMATION_EXPIRED",
          "This order confirmation has expired.",
          {
            hint: "Call preview_order again and ask the user to confirm.",
          },
        );
      }

      const parsedSnapshot = confirmationSnapshotSchema.safeParse(
        confirmation.snapshot,
      );
      if (!parsedSnapshot.success) {
        throw new AppError(
          "CONFIRMATION_INVALID",
          "No valid confirmation for this id.",
          {
            hint: "Call preview_order, show it to the user, and wait for a yes.",
          },
        );
      }
      const snapshot = parsedSnapshot.data;

      const cartLockRows = await tx
        .select()
        .from(carts)
        .where(eq(carts.userId, userId))
        .for("update");

      const lockedCart = cartLockRows[0];
      if (!lockedCart || !lockedCart.restaurantId) {
        throw new AppError(
          "CONFIRMATION_STALE",
          "Your cart changed after the preview.",
          {
            hint: "Call preview_order again and get confirmation for the updated cart.",
          },
        );
      }

      let liveState: Awaited<ReturnType<typeof loadValidatedCartState>>;
      try {
        liveState = await loadValidatedCartState(
          tx,
          userId,
          profile,
          snapshot.avoid_allergens,
          "place_order",
        );
      } catch (error) {
        if (error instanceof AppError && error.code === "CART_EMPTY") {
          throw new AppError(
            "CONFIRMATION_STALE",
            "Your cart changed after the preview.",
            {
              hint: "Call preview_order again and get confirmation for the updated cart.",
            },
          );
        }
        throw error;
      }

      if (liveState.cartHash !== confirmation.cartHash) {
        throw new AppError(
          "CONFIRMATION_STALE",
          "Your cart changed after the preview.",
          {
            hint: "Call preview_order again and get confirmation for the updated cart.",
          },
        );
      }

      if (confirmation.requiresReconfirm && !input.reconfirm) {
        const reasonText = confirmation.reconfirmReasons.includes(
          "HIGH_VALUE",
        )
          ? `above ₹${HIGH_VALUE_THRESHOLD_INR}`
          : "above the stated budget";
        throw new AppError(
          "RECONFIRM_REQUIRED",
          `This order is ₹${confirmation.totalInr}, ${reasonText}.`,
          {
            hint: "Ask the user to confirm the amount again, then call place_order with reconfirm: true.",
          },
        );
      }

      const orderId = randomUUID();
      const nextTransitionAt = new Date(now.getTime() + 20_000);

      const [insertedOrder] = await tx
        .insert(orders)
        .values({
          id: orderId,
          userId,
          restaurantId: snapshot.restaurant_id,
          confirmationId: confirmation.id,
          status: "PLACED",
          totalInr: snapshot.total_inr,
          address: snapshot.delivery_address,
          etaMinutes: snapshot.eta_minutes,
          prepTimeMin: snapshot.prep_time_min,
          travelMin: snapshot.travel_min,
          nextTransitionAt,
          placedAt: now,
          acceptedAt: null,
          preparingAt: null,
          outForDeliveryAt: null,
          deliveredAt: null,
          cancelledAt: null,
          cancelReason: null,
        })
        .returning();

      if (!insertedOrder) {
        throw new AppError("INTERNAL_ERROR", "Order could not be created.", {
          hint: "Try again or contact support if the problem persists.",
        });
      }

      await tx.insert(orderItems).values(
        snapshot.items.map((item) => ({
          orderId,
          dishId: item.dish_id,
          name: item.name,
          unitPriceInr: item.unit_price_inr,
          quantity: item.quantity,
        })),
      );

      await tx
        .update(orderConfirmations)
        .set({ consumedAt: now, orderId })
        .where(eq(orderConfirmations.id, confirmation.id));

      await tx
        .delete(cartItems)
        .where(eq(cartItems.cartId, liveState.cartId));
      await tx
        .update(carts)
        .set({ restaurantId: null, updatedAt: now })
        .where(eq(carts.id, liveState.cartId));

      await emitEvent(tx, {
        type: "cart.cleared",
        userId,
        entityType: "cart",
        entityId: liveState.cartId,
        payload: { reason: "order_placed" },
      });

      await emitEvent(tx, {
        type: "order.placed",
        userId,
        entityType: "order",
        entityId: orderId,
        payload: {
          order_id: orderId,
          restaurant_id: snapshot.restaurant_id,
          total_inr: snapshot.total_inr,
          confirmation_id: confirmation.id,
        },
      });

      return {
        order: formatOrder(
          insertedOrder,
          snapshot.restaurant_name,
          snapshot.items.map((item) => ({
            dishId: item.dish_id,
            name: item.name,
            unitPriceInr: item.unit_price_inr,
            quantity: item.quantity,
          })),
        ),
        replayed: false,
      };
    });
  },

  async listOrders(
    userId: string,
    limit = 20,
  ): Promise<{ orders: OrderResponse[] }> {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 50);

    const rows = await db
      .select()
      .from(orders)
      .where(eq(orders.userId, userId))
      .orderBy(desc(orders.placedAt))
      .limit(safeLimit);

    const refreshedRows: OrderRow[] = [];
    for (const row of rows) {
      if (row.status !== "DELIVERED" && row.status !== "CANCELLED") {
        const advanced = await advanceOrder(row.id);
        refreshedRows.push(advanced ?? row);
      } else {
        refreshedRows.push(row);
      }
    }

    if (refreshedRows.length === 0) {
      return { orders: [] };
    }

    const orderIds = refreshedRows.map((row) => row.id);
    const restaurantIds = Array.from(
      new Set(refreshedRows.map((row) => row.restaurantId)),
    );

    const [restaurantRows, allItemRows] = await Promise.all([
      db
        .select({ id: restaurants.id, name: restaurants.name })
        .from(restaurants)
        .where(inArray(restaurants.id, restaurantIds)),
      db
        .select()
        .from(orderItems)
        .where(inArray(orderItems.orderId, orderIds)),
    ]);

    const restaurantNameMap = new Map(
      restaurantRows.map((r) => [r.id, r.name]),
    );
    const itemsByOrder = new Map<string, OrderItemRow[]>();

    for (const item of allItemRows) {
      const list = itemsByOrder.get(item.orderId) ?? [];
      list.push(item);
      itemsByOrder.set(item.orderId, list);
    }

    return {
      orders: refreshedRows.map((row) =>
        formatOrder(
          row,
          restaurantNameMap.get(row.restaurantId) ?? row.restaurantId,
          itemsByOrder.get(row.id) ?? [],
        ),
      ),
    };
  },

  async trackOrder(userId: string, orderId: string): Promise<OrderResponse> {
    if (!UUID_REGEX.test(orderId)) {
      throw new AppError("NOT_FOUND", "Order not found.", {
        hint: "Check the order id and try again.",
      });
    }

    const initialRows = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .limit(1);

    if (initialRows.length === 0) {
      throw new AppError("NOT_FOUND", "Order not found.", {
        hint: "Check the order id and try again.",
      });
    }

    const order = await advanceOrder(orderId);
    if (!order || order.userId !== userId) {
      throw new AppError("NOT_FOUND", "Order not found.", {
        hint: "Check the order id and try again.",
      });
    }

    return loadOrderResponse(db, order);
  },

  async cancelOrder(
    userId: string,
    orderId: string,
    reason?: string,
  ): Promise<OrderResponse> {
    if (!UUID_REGEX.test(orderId)) {
      throw new AppError("NOT_FOUND", "Order not found.", {
        hint: "Check the order id and try again.",
      });
    }

    const initialRows = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .limit(1);

    if (initialRows.length === 0) {
      throw new AppError("NOT_FOUND", "Order not found.", {
        hint: "Check the order id and try again.",
      });
    }

    const current = await advanceOrder(orderId);
    if (!current || current.userId !== userId) {
      throw new AppError("NOT_FOUND", "Order not found.", {
        hint: "Check the order id and try again.",
      });
    }

    if (current.status === "CANCELLED") {
      return loadOrderResponse(db, current);
    }

    if (current.status !== "PLACED" && current.status !== "ACCEPTED") {
      throw new AppError(
        "CANCEL_NOT_ALLOWED",
        `Order is already ${current.status} and cannot be cancelled.`,
        {
          hint: "Orders can only be cancelled while PLACED or ACCEPTED.",
        },
      );
    }

    const updated = await db.transaction(async (tx) => {
      const rows = await tx
        .update(orders)
        .set({
          status: "CANCELLED",
          cancelledAt: new Date(),
          cancelReason: reason?.trim() || null,
          nextTransitionAt: null,
        })
        .where(
          and(
            eq(orders.id, orderId),
            eq(orders.userId, userId),
            inArray(orders.status, ["PLACED", "ACCEPTED"]),
          ),
        )
        .returning();

      const cancelledOrder = rows[0];
      if (!cancelledOrder) {
        return null;
      }

      await emitEvent(tx, {
        type: "order.cancelled",
        userId,
        entityType: "order",
        entityId: orderId,
        payload: {
          order_id: orderId,
          status_at_cancel: current.status,
          reason: reason?.trim() || null,
        },
      });

      return cancelledOrder;
    });

    if (!updated) {
      const refetched = await db
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
        .limit(1);

      const refetchedOrder = refetched[0];
      if (refetchedOrder?.status === "CANCELLED") {
        return loadOrderResponse(db, refetchedOrder);
      }

      throw new AppError(
        "CANCEL_NOT_ALLOWED",
        `Order is already ${refetchedOrder?.status ?? "PREPARING"} and cannot be cancelled.`,
        {
          hint: "Orders can only be cancelled while PLACED or ACCEPTED.",
        },
      );
    }

    return loadOrderResponse(db, updated);
  },
};
