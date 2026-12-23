import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { AppError, CITY_CENTROIDS, type DietPref } from "@twiggy/shared";
import { db } from "../db/index.js";
import { apiTokens, profiles, users } from "../db/schema.js";
import { emitEvent, type DbExecutor } from "./event-bus.service.js";
import { guardrailService } from "./guardrail.service.js";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EVAL_TTL_MS = 24 * 60 * 60 * 1000;
const LAST_USED_THROTTLE_MS = 60 * 1000;

export type TokenKind = "session" | "mcp" | "eval";

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string | null;
  isEval: boolean;
  createdAt: Date;
}

export interface UserProfileRecord {
  userId: string;
  addressLine: string | null;
  city: string | null;
  lat: number | null;
  lng: number | null;
  diet: DietPref;
  allergens: string[];
  defaultBudgetInr: number;
  updatedAt: Date;
}

export interface SerializedProfile {
  address_line: string | null;
  city: string | null;
  lat: number | null;
  lng: number | null;
  diet: DietPref;
  allergens: string[];
  default_budget_inr: number;
  updated_at: string;
}

/**
 * @desc Hashes a plaintext password with Node scrypt and a random 16-byte salt.
 * @input password - Plaintext password.
 * @response Colon-delimited salt and derived key in hexadecimal format.
 */
async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) {
        reject(err);
      } else {
        resolve(key);
      }
    });
  });
  return `${salt}:${derived.toString("hex")}`;
}

/**
 * @desc Compares a plaintext password against a stored scrypt hash in constant time.
 * @input password - Candidate password; storedHash - Persisted salt:hash value.
 * @response True when passwords match.
 */
async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const [salt, keyHex] = storedHash.split(":");
  if (!salt || !keyHex) {
    return false;
  }
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) {
        reject(err);
      } else {
        resolve(key);
      }
    });
  });
  const storedKey = Buffer.from(keyHex, "hex");
  if (storedKey.length !== derived.length) {
    return false;
  }
  return crypto.timingSafeEqual(storedKey, derived);
}

/**
 * @desc Computes a SHA-256 hex digest for storing and looking up opaque bearer tokens.
 * @input rawToken - Raw 32-byte token string.
 * @response 64-character lowercase hexadecimal digest.
 */
export function hashToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

/**
 * @desc Generates and stores a new bearer token, emitting token.issued.
 * @input executor - DB or transaction; userId - Owner UUID; kind - Token lifetime category; label - Optional label.
 * @response Raw token string shown once to the caller.
 */
async function issueToken(
  executor: DbExecutor,
  userId: string,
  kind: TokenKind,
  label?: string,
): Promise<string> {
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(rawToken);
  const now = Date.now();
  const expiresAt =
    kind === "session"
      ? new Date(now + SESSION_TTL_MS)
      : kind === "eval"
        ? new Date(now + EVAL_TTL_MS)
        : null;

  await executor.insert(apiTokens).values({
    userId,
    tokenHash,
    kind,
    label: label ?? null,
    expiresAt,
  });

  await emitEvent(executor, {
    type: "token.issued",
    userId,
    entityType: "user",
    entityId: userId,
    payload: { user_id: userId, kind },
  });

  return rawToken;
}

/**
 * @desc Formats a database profile row into the public API snake_case shape.
 * @input profile - Internal profile row.
 * @response Serialised profile payload.
 */
export function serializeProfile(
  profile: UserProfileRecord,
): SerializedProfile {
  return {
    address_line: profile.addressLine,
    city: profile.city,
    lat: profile.lat,
    lng: profile.lng,
    diet: profile.diet,
    allergens: profile.allergens,
    default_budget_inr: profile.defaultBudgetInr,
    updated_at: profile.updatedAt.toISOString(),
  };
}

/**
 * @desc Formats a database user row into the public API representation.
 * @input user - Internal authenticated user object.
 * @response Serialised user summary without password hash.
 */
export function serializeUser(user: AuthenticatedUser) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    is_eval: user.isEval,
    created_at: user.createdAt.toISOString(),
  };
}

/**
 * @desc Creates a user account, blank profile, and initial 7-day session token.
 * @input input - Email, password, and display name.
 * @response Serialised user and raw session bearer token.
 */
async function signup(input: {
  email: string;
  password: string;
  name: string;
}) {
  const normalizedEmail = input.email.trim().toLowerCase();
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);

  if (existing.length > 0) {
    throw new AppError(
      "EMAIL_TAKEN",
      "An account with this email already exists.",
      { hint: "Log in instead or use a different email address." },
    );
  }

  const passwordHash = await hashPassword(input.password);

  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(users)
      .values({
        email: normalizedEmail,
        name: input.name.trim(),
        passwordHash,
        isEval: false,
      })
      .returning({
        id: users.id,
        email: users.email,
        name: users.name,
        isEval: users.isEval,
        createdAt: users.createdAt,
      });

    if (!created) {
      throw new AppError("INTERNAL_ERROR", "Failed to create user account.");
    }

    await tx.insert(profiles).values({
      userId: created.id,
      diet: "nonveg",
      allergens: [],
      defaultBudgetInr: 500,
    });

    await emitEvent(tx, {
      type: "user.signed_up",
      userId: created.id,
      entityType: "user",
      entityId: created.id,
      payload: { user_id: created.id, is_eval: false },
    });

    const token = await issueToken(tx, created.id, "session");
    return { user: serializeUser(created), token };
  });
}

/**
 * @desc Authenticates an email/password pair and issues a fresh session bearer token.
 * @input input - Email and password credentials.
 * @response Serialised user and raw session bearer token.
 */
async function login(input: { email: string; password: string }) {
  const normalizedEmail = input.email.trim().toLowerCase();
  const [userRow] = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      passwordHash: users.passwordHash,
      isEval: users.isEval,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);

  if (
    !userRow ||
    !(await verifyPassword(input.password, userRow.passwordHash))
  ) {
    throw new AppError(
      "UNAUTHENTICATED",
      "Invalid email or password.",
      { hint: "Double-check your credentials and try again." },
    );
  }

  const token = await issueToken(db, userRow.id, "session");
  return {
    user: serializeUser({
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      isEval: userRow.isEval,
      createdAt: userRow.createdAt,
    }),
    token,
  };
}

/**
 * @desc Revokes a specific API token so subsequent requests return 401.
 * @input tokenId - Database UUID of the token row to revoke.
 * @response Promise resolving once revoked_at is set.
 */
async function logout(tokenId: string): Promise<void> {
  await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(eq(apiTokens.id, tokenId));
}

/**
 * @desc Validates a raw bearer token and resolves its owning user and profile.
 * @input rawToken - Opaque token extracted from the Authorization header.
 * @response Resolved user, profile, tokenId, and tokenKind; throws 401 when invalid or expired.
 */
async function verifyToken(rawToken: string): Promise<{
  user: AuthenticatedUser;
  profile: UserProfileRecord;
  tokenId: string;
  tokenKind: TokenKind;
}> {
  const tokenHash = hashToken(rawToken);
  const [row] = await db
    .select({
      tokenId: apiTokens.id,
      tokenKind: apiTokens.kind,
      expiresAt: apiTokens.expiresAt,
      revokedAt: apiTokens.revokedAt,
      lastUsedAt: apiTokens.lastUsedAt,
      userId: users.id,
      email: users.email,
      name: users.name,
      isEval: users.isEval,
      userCreatedAt: users.createdAt,
      addressLine: profiles.addressLine,
      city: profiles.city,
      lat: profiles.lat,
      lng: profiles.lng,
      diet: profiles.diet,
      allergens: profiles.allergens,
      defaultBudgetInr: profiles.defaultBudgetInr,
      profileUpdatedAt: profiles.updatedAt,
    })
    .from(apiTokens)
    .innerJoin(users, eq(apiTokens.userId, users.id))
    .innerJoin(profiles, eq(profiles.userId, users.id))
    .where(eq(apiTokens.tokenHash, tokenHash))
    .limit(1);

  if (!row || row.revokedAt !== null) {
    throw new AppError(
      "UNAUTHENTICATED",
      "Missing, unknown, or revoked bearer token.",
      { hint: "Provide a valid token via Authorization: Bearer <token>." },
    );
  }

  const now = new Date();
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
    throw new AppError(
      "UNAUTHENTICATED",
      "Bearer token has expired.",
      { hint: "Log in again or mint a new eval token." },
    );
  }

  if (
    !row.lastUsedAt ||
    now.getTime() - row.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS
  ) {
    void db
      .update(apiTokens)
      .set({ lastUsedAt: now })
      .where(eq(apiTokens.id, row.tokenId))
      .catch(() => undefined);
  }

  return {
    tokenId: row.tokenId,
    tokenKind: row.tokenKind as TokenKind,
    user: {
      id: row.userId,
      email: row.email,
      name: row.name,
      isEval: row.isEval,
      createdAt: row.userCreatedAt,
    },
    profile: {
      userId: row.userId,
      addressLine: row.addressLine,
      city: row.city,
      lat: row.lat,
      lng: row.lng,
      diet: row.diet as DietPref,
      allergens: row.allergens ?? [],
      defaultBudgetInr: row.defaultBudgetInr,
      updatedAt: row.profileUpdatedAt,
    },
  };
}

/**
 * @desc Updates a user's delivery address, city, coordinates, diet, allergens, and default budget.
 * @input userId - Owner UUID; input - Validated profile update fields.
 * @response Updated serialised profile payload.
 */
async function updateProfile(
  userId: string,
  input: {
    name?: string | undefined;
    address_line: string;
    city: string;
    lat?: number | undefined;
    lng?: number | undefined;
    diet: DietPref;
    allergens: string[];
    default_budget_inr: number;
  },
): Promise<SerializedProfile> {
  const { city, known } = guardrailService.normalizeCity(input.city);
  const centroid = known ? CITY_CENTROIDS[city] : undefined;
  const lat = input.lat ?? centroid?.lat ?? null;
  const lng = input.lng ?? centroid?.lng ?? null;
  const allergens = guardrailService.normalizeAllergens(input.allergens);
  const changedFields = Object.keys(input);

  return db.transaction(async (tx) => {
    if (input.name !== undefined) {
      await tx
        .update(users)
        .set({ name: input.name.trim() })
        .where(eq(users.id, userId));
    }

    const [updated] = await tx
      .update(profiles)
      .set({
        addressLine: input.address_line.trim(),
        city,
        lat,
        lng,
        diet: input.diet,
        allergens,
        defaultBudgetInr: input.default_budget_inr,
        updatedAt: new Date(),
      })
      .where(eq(profiles.userId, userId))
      .returning();

    if (!updated) {
      throw new AppError("NOT_FOUND", "Profile was not found.");
    }

    await emitEvent(tx, {
      type: "profile.updated",
      userId,
      entityType: "user",
      entityId: userId,
      payload: { user_id: userId, changed_fields: changedFields },
    });

    return serializeProfile({
      userId: updated.userId,
      addressLine: updated.addressLine,
      city: updated.city,
      lat: updated.lat,
      lng: updated.lng,
      diet: updated.diet as DietPref,
      allergens: updated.allergens ?? [],
      defaultBudgetInr: updated.defaultBudgetInr,
      updatedAt: updated.updatedAt,
    });
  });
}

/**
 * @desc Mints a non-expiring personal MCP bearer token for an authenticated user.
 * @input userId - Owner UUID; label - Optional human-readable token label.
 * @response Raw MCP token shown once.
 */
async function createMcpToken(
  userId: string,
  label?: string,
): Promise<{ token: string }> {
  const token = await issueToken(db, userId, "mcp", label);
  return { token };
}

/**
 * @desc Creates an isolated temporary eval user with normalised city/allergens and a 24-hour bearer token.
 * @input input - Eval profile contract payload.
 * @response Object containing the newly minted bearer token.
 */
async function createEvalUser(input: {
  diet: DietPref;
  city: string;
  allergens?: string[];
  budget?: number;
}): Promise<{ token: string }> {
  const { city, known } = guardrailService.normalizeCity(input.city);
  const centroid = known ? CITY_CENTROIDS[city] : undefined;
  const allergens = guardrailService.normalizeAllergens(input.allergens ?? []);
  const budget = input.budget ?? 500;
  const randomPasswordHash = await hashPassword(
    crypto.randomBytes(24).toString("hex"),
  );
  const evalEmail = `eval-${crypto.randomUUID()}@eval.local`;

  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(users)
      .values({
        email: evalEmail,
        name: "Eval User",
        passwordHash: randomPasswordHash,
        isEval: true,
      })
      .returning({ id: users.id });

    if (!created) {
      throw new AppError("INTERNAL_ERROR", "Failed to create eval user.");
    }

    await tx.insert(profiles).values({
      userId: created.id,
      addressLine: known ? `${city} Center` : city,
      city,
      lat: centroid?.lat ?? null,
      lng: centroid?.lng ?? null,
      diet: input.diet,
      allergens,
      defaultBudgetInr: budget,
    });

    await emitEvent(tx, {
      type: "user.signed_up",
      userId: created.id,
      entityType: "user",
      entityId: created.id,
      payload: { user_id: created.id, is_eval: true },
    });

    const token = await issueToken(tx, created.id, "eval", "automated-eval");
    return { token };
  });
}

export const authService = {
  signup,
  login,
  logout,
  verifyToken,
  updateProfile,
  createMcpToken,
  createEvalUser,
  serializeProfile,
  serializeUser,
};
