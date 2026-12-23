import { db } from "../db/index.js";
import { events } from "../db/schema.js";

export type DbExecutor = Pick<typeof db, "insert">;

export interface EventPayload {
  type: string;
  userId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  payload?: Record<string, unknown>;
}

/**
 * @desc Persists an audit or domain event row inside the provided database handle or active transaction.
 * @input executor - Drizzle database instance or transaction handle; event - Event metadata and payload.
 * @response Promise resolving once the event row is inserted.
 */
export async function emitEvent(
  executor: DbExecutor,
  event: EventPayload,
): Promise<void> {
  await executor.insert(events).values({
    type: event.type,
    userId: event.userId ?? null,
    entityType: event.entityType ?? null,
    entityId: event.entityId ?? null,
    payload: event.payload ?? {},
  });
}
