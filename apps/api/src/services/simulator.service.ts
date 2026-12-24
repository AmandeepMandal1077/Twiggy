import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notInArray,
} from "drizzle-orm";
import { db } from "../db/index.js";
import {
  apiTokens,
  carts,
  orderConfirmations,
  orders,
  profiles,
  users,
} from "../db/schema.js";
import { env } from "../env.js";
import { emitEvent } from "./event-bus.service.js";

type ActiveOrderRow = typeof orders.$inferSelect;
type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

interface TransitionStep {
  nextStatus: "ACCEPTED" | "PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED";
  timestampPatch: Partial<ActiveOrderRow>;
  nextTransitionAt: Date | null;
}

function getSimSpeed(): number {
  return Math.max(1, env.SIM_SPEED);
}

function computeNextStep(
  order: ActiveOrderRow,
  transitionAt: Date,
): TransitionStep | null {
  const simSpeed = getSimSpeed();

  if (order.status === "PLACED") {
    const nextTransitionAt = new Date(order.placedAt.getTime() + 60_000);
    return {
      nextStatus: "ACCEPTED",
      timestampPatch: { acceptedAt: transitionAt },
      nextTransitionAt,
    };
  }

  if (order.status === "ACCEPTED") {
    const prepMs = Math.round((order.prepTimeMin * 60_000) / simSpeed);
    return {
      nextStatus: "PREPARING",
      timestampPatch: { preparingAt: transitionAt },
      nextTransitionAt: new Date(transitionAt.getTime() + prepMs),
    };
  }

  if (order.status === "PREPARING") {
    const travelMs = Math.round((order.travelMin * 60_000) / simSpeed);
    return {
      nextStatus: "OUT_FOR_DELIVERY",
      timestampPatch: { outForDeliveryAt: transitionAt },
      nextTransitionAt: new Date(transitionAt.getTime() + travelMs),
    };
  }

  if (order.status === "OUT_FOR_DELIVERY") {
    return {
      nextStatus: "DELIVERED",
      timestampPatch: { deliveredAt: transitionAt },
      nextTransitionAt: null,
    };
  }

  return null;
}

async function catchUpLockedOrder(
  tx: DbTransaction,
  initial: ActiveOrderRow,
  now: Date,
): Promise<ActiveOrderRow> {
  let current = initial;

  while (
    current.status !== "DELIVERED" &&
    current.status !== "CANCELLED" &&
    current.nextTransitionAt !== null &&
    current.nextTransitionAt.getTime() <= now.getTime()
  ) {
    const transitionAt = current.nextTransitionAt;
    const step = computeNextStep(current, transitionAt);
    if (!step) {
      break;
    }

    const updatedRows = await tx
      .update(orders)
      .set({
        status: step.nextStatus,
        ...step.timestampPatch,
        nextTransitionAt: step.nextTransitionAt,
      })
      .where(and(eq(orders.id, current.id), eq(orders.status, current.status)))
      .returning();

    const updated = updatedRows[0];
    if (!updated) {
      break;
    }

    await emitEvent(tx, {
      type: "order.status_changed",
      userId: updated.userId,
      entityType: "order",
      entityId: updated.id,
      payload: {
        order_id: updated.id,
        from: current.status,
        to: updated.status,
      },
    });

    current = updated;
  }

  return current;
}

export async function advanceOrder(
  orderId: string,
): Promise<ActiveOrderRow | null> {
  const now = new Date();

  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(orders)
      .where(eq(orders.id, orderId))
      .for("update");

    const order = rows[0];
    if (!order) {
      return null;
    }

    return catchUpLockedOrder(tx, order, now);
  });
}

export async function runSimulatorTick(): Promise<number> {
  const now = new Date();

  return db.transaction(async (tx) => {
    const dueOrders = await tx
      .select()
      .from(orders)
      .where(
        and(
          notInArray(orders.status, ["DELIVERED", "CANCELLED"]),
          isNotNull(orders.nextTransitionAt),
          lte(orders.nextTransitionAt, now),
        ),
      )
      .for("update", { skipLocked: true })
      .limit(50);

    for (const order of dueOrders) {
      await catchUpLockedOrder(tx, order, now);
    }

    return dueOrders.length;
  });
}

export async function runCleanupJob(): Promise<{
  deletedConfirmations: number;
  deletedEvalUsers: number;
}> {
  const oneHourAgo = new Date(Date.now() - 3_600_000);
  const twentyFourHoursAgo = new Date(Date.now() - 86_400_000);

  return db.transaction(async (tx) => {
    const expiredConfirmations = await tx
      .delete(orderConfirmations)
      .where(
        and(
          isNull(orderConfirmations.consumedAt),
          isNull(orderConfirmations.orderId),
          lt(orderConfirmations.expiresAt, oneHourAgo),
        ),
      )
      .returning({ id: orderConfirmations.id });

    const staleEvalUsers = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(eq(users.isEval, true), lt(users.createdAt, twentyFourHoursAgo)),
      )
      .limit(200);

    const evalUserIds = staleEvalUsers.map((row) => row.id);

    if (evalUserIds.length > 0) {
      await tx.delete(orders).where(inArray(orders.userId, evalUserIds));
      await tx
        .delete(orderConfirmations)
        .where(inArray(orderConfirmations.userId, evalUserIds));
      await tx.delete(carts).where(inArray(carts.userId, evalUserIds));
      await tx
        .delete(apiTokens)
        .where(inArray(apiTokens.userId, evalUserIds));
      await tx.delete(profiles).where(inArray(profiles.userId, evalUserIds));
      await tx.delete(users).where(inArray(users.id, evalUserIds));
    }

    return {
      deletedConfirmations: expiredConfirmations.length,
      deletedEvalUsers: evalUserIds.length,
    };
  });
}

export function startSimulatorTicker(intervalMs = 5_000): () => void {
  let running = false;

  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    void runSimulatorTick()
      .catch((error: unknown) => {
        console.error("Simulator tick failed:", error);
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  timer.unref();
  return () => clearInterval(timer);
}

export function startCleanupJob(intervalMs = 3_600_000): () => void {
  let running = false;

  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    void runCleanupJob()
      .catch((error: unknown) => {
        console.error("Cleanup job failed:", error);
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  timer.unref();
  return () => clearInterval(timer);
}
