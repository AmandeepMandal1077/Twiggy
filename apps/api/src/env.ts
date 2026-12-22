import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({
  path: fileURLToPath(new URL("../../../.env", import.meta.url)),
});

const booleanFlagSchema = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) return true;
    return value.toLowerCase() !== "false" && value !== "0";
  });

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().positive().default(3001),
  SIM_SPEED: z.coerce.number().positive().default(20),
  TRAVEL_BASE_MIN: z.coerce.number().int().min(0).default(3),
  TRAVEL_MIN_PER_KM: z.coerce.number().positive().default(2),
  ENABLE_EVAL_ENDPOINT: booleanFlagSchema,
  ALLOWED_ORIGINS: z.string().default("http://localhost:3000"),
  DATA_DIR: z.string().optional(),
  LLM_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default("gemini-2.5-flash"),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid environment variables: ${parsed.error.message}`);
}

export const env = {
  ...parsed.data,
  allowedOriginsList: parsed.data.ALLOWED_ORIGINS.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
};
