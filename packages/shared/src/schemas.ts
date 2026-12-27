import { z } from "zod";
import {
  CUISINES,
  DEFAULT_BUDGET_INR,
  DIET_PREFS,
  MAX_ITEM_QUANTITY,
  ORDER_STATUSES,
  RECONFIRM_REASONS,
  VEG_TYPES,
  WARNING_CODES,
} from "./constants.js";

export const dietPrefSchema = z.enum(DIET_PREFS);
export const vegTypeSchema = z.enum(VEG_TYPES);
export const cuisineSchema = z.enum(CUISINES);
export const orderStatusSchema = z.enum(ORDER_STATUSES);
export const warningCodeSchema = z.enum(WARNING_CODES);
export const reconfirmReasonSchema = z.enum(RECONFIRM_REASONS);

export const signupInputSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(100),
});

export const loginInputSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(128),
});

export const profileUpdateInputSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  address_line: z.string().trim().min(1).max(250),
  city: z.string().trim().min(1).max(80),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  diet: dietPrefSchema,
  allergens: z.array(z.string().trim().min(1).max(50)).default([]),
  default_budget_inr: z
    .number()
    .int()
    .positive()
    .max(100000)
    .default(DEFAULT_BUDGET_INR),
});

export const evalTokenInputSchema = z.object({
  diet: dietPrefSchema,
  city: z.string().trim().min(1).max(80),
  allergens: z.array(z.string().trim().min(1).max(50)).optional().default([]),
  budget: z
    .number()
    .int()
    .positive()
    .max(100000)
    .optional()
    .default(DEFAULT_BUDGET_INR),
});

export const mcpTokenCreateInputSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
});

export const userSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  name: z.string().nullable(),
  is_eval: z.boolean(),
  created_at: z.string(),
});

export const profileSchema = z.object({
  user_id: z.string().uuid(),
  address_line: z.string().nullable(),
  city: z.string().nullable(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  diet: dietPrefSchema,
  allergens: z.array(z.string()),
  default_budget_inr: z.number().int().positive(),
  updated_at: z.string(),
});

export const authResponseSchema = z.object({
  user: userSchema,
  token: z.string().min(1),
});

export const meResponseSchema = z.object({
  user: userSchema,
  profile: profileSchema,
});

export const dishOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  price_inr: z.number().int().positive(),
  veg_type: vegTypeSchema,
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z.array(z.string()).nullable(),
  prep_time_min: z.number().int().positive(),
  rating: z.number().min(0).max(5).optional(),
  eta_min: z.number().int().positive(),
});

export const restaurantSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  cuisine: cuisineSchema,
  rating: z.number().min(0).max(5),
  is_open: z.boolean(),
  open_hours: z.string(),
  distance_km: z.number().min(0),
  eta_min: z.number().int().positive(),
  matching_dishes: z.array(dishOutputSchema),
});

export const relaxationHintSchema = z.object({
  drop: z.string().optional(),
  raise_max_price_inr: z.number().int().positive().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
  would_return: z.number().int().min(0).optional(),
});

export const searchRestaurantsInputSchema = z.object({
  query: z.string().trim().min(1).max(120).optional(),
  cuisine: cuisineSchema.optional(),
  veg_only: z.boolean().optional(),
  max_price_inr: z.number().int().positive().optional(),
  min_rating: z.number().min(0).max(5).optional(),
  max_eta_min: z.number().int().positive().optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  max_spice: z.number().int().min(0).max(5).optional(),
  open_now: z.boolean().optional().default(true),
  avoid_allergens: z.array(z.string().trim().min(1).max(50)).optional(),
  limit: z.number().int().min(1).max(20).optional().default(10),
  offset: z.number().int().min(0).optional().default(0),
});

export const restaurantSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(120).optional(),
  cuisine: cuisineSchema.optional(),
  veg: z.boolean().optional(),
  max_price: z.coerce.number().int().positive().optional(),
  min_rating: z.coerce.number().min(0).max(5).optional(),
  max_eta: z.coerce.number().int().positive().optional(),
  min_spice: z.coerce.number().int().min(0).max(5).optional(),
  max_spice: z.coerce.number().int().min(0).max(5).optional(),
  open_now: z.boolean().optional().default(true),
  avoid_allergens: z.array(z.string().trim().min(1).max(50)).optional(),
  limit: z.coerce.number().int().min(1).max(20).optional().default(10),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

export const menuQuerySchema = z.object({
  veg: z.boolean().optional(),
  max_price: z.coerce.number().int().positive().optional(),
  min_spice: z.coerce.number().int().min(0).max(5).optional(),
  max_spice: z.coerce.number().int().min(0).max(5).optional(),
  avoid_allergens: z.array(z.string().trim().min(1).max(50)).optional(),
});

export const searchRestaurantsOutputSchema = z.object({
  restaurants: z.array(restaurantSummarySchema),
  hidden_dish_count: z.number().int().min(0),
  relaxation_hints: z.array(relaxationHintSchema),
});

export const getMenuInputSchema = z.object({
  restaurant_id: z.string().trim().min(1),
  veg_only: z.boolean().optional(),
  max_price_inr: z.number().int().positive().optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  max_spice: z.number().int().min(0).max(5).optional(),
  avoid_allergens: z.array(z.string().trim().min(1).max(50)).optional(),
});

export const getMenuOutputSchema = z.object({
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
    cuisine: cuisineSchema,
    rating: z.number().min(0).max(5),
    is_open: z.boolean(),
    open_hours: z.string(),
    description: z.string(),
    eta_min: z.number().int().positive(),
  }),
  dishes: z.array(dishOutputSchema),
  hidden_dish_count: z.number().int().min(0),
  hidden_dishes: z.array(
    z.object({ name: z.string(), reason: z.string() }),
  ),
});

export const addToCartInputSchema = z.object({
  dish_id: z.string().trim().min(1),
  quantity: z
    .number()
    .int()
    .min(0)
    .max(MAX_ITEM_QUANTITY)
    .optional()
    .default(1),
  mode: z.enum(["add", "set"]).optional().default("add"),
  replace_cart: z.boolean().optional().default(false),
  avoid_allergens: z.array(z.string().trim().min(1).max(50)).optional(),
});

export const cartItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  unit_price_inr: z.number().int().positive(),
  quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY),
  line_total_inr: z.number().int().positive(),
  spice_level: z.number().int().min(0).max(5),
  veg_type: vegTypeSchema,
  jain_friendly: z.boolean(),
  allergens: z.array(z.string()),
  prep_time_min: z.number().int().positive(),
});

export const cartOutputSchema = z.object({
  restaurant: z
    .object({
      id: z.string(),
      name: z.string(),
      city: z.string(),
      is_open: z.boolean(),
    })
    .nullable(),
  items: z.array(cartItemSchema),
  subtotal_inr: z.number().int().min(0),
  total_inr: z.number().int().min(0),
  eta_minutes: z.number().int().positive().nullable(),
  budget_inr: z.number().int().positive(),
  over_default_budget: z.boolean(),
  warnings: z.array(warningCodeSchema),
});

export const previewOrderInputSchema = z.object({
  budget_inr: z.number().int().positive().optional(),
  avoid_allergens: z.array(z.string().trim().min(1).max(50)).optional(),
});

export const previewOrderOutputSchema = z.object({
  confirmation_id: z.string(),
  expires_at: z.string(),
  cart: cartOutputSchema,
  delivery_address: z.object({
    address_line: z.string(),
    city: z.string(),
  }),
  total_inr: z.number().int().min(0),
  eta_minutes: z.number().int().positive(),
  payment_method: z.literal("COD"),
  over_default_budget: z.boolean(),
  requires_reconfirm: z.boolean(),
  reconfirm_reasons: z.array(reconfirmReasonSchema),
  warnings: z.array(warningCodeSchema),
});

export const placeOrderInputSchema = z.object({
  confirmation_id: z.string().trim().min(1),
  reconfirm: z.boolean().optional().default(false),
});

export const orderItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  unit_price_inr: z.number().int().positive(),
  quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY),
});

export const orderStatusHistoryEntrySchema = z.object({
  status: orderStatusSchema,
  at: z.string(),
});

export const orderOutputSchema = z.object({
  order_id: z.string().uuid(),
  status: orderStatusSchema,
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
  }),
  items: z.array(orderItemSchema),
  total_inr: z.number().int().min(0),
  eta_minutes: z.number().int().positive(),
  remaining_eta_min: z.number().int().min(0),
  estimated_delivery_at: z.string(),
  status_history: z.array(orderStatusHistoryEntrySchema),
  cancellable: z.boolean(),
});

export const trackOrderInputSchema = z.object({
  order_id: z.string().uuid(),
});

export const cancelOrderInputSchema = z.object({
  order_id: z.string().uuid(),
  reason: z.string().trim().min(1).max(200).optional(),
});

export const cancelOrderBodySchema = z.object({
  reason: z.string().trim().min(1).max(200).optional(),
});

export const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    hint: z.string().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export type SignupInput = z.infer<typeof signupInputSchema>;
export type LoginInput = z.infer<typeof loginInputSchema>;
export type ProfileUpdateInput = z.infer<typeof profileUpdateInputSchema>;
export type EvalTokenInput = z.infer<typeof evalTokenInputSchema>;
export type UserDto = z.infer<typeof userSchema>;
export type ProfileDto = z.infer<typeof profileSchema>;
export type DishOutput = z.infer<typeof dishOutputSchema>;
export type RestaurantSummary = z.infer<typeof restaurantSummarySchema>;
export type RelaxationHint = z.infer<typeof relaxationHintSchema>;
export type SearchRestaurantsInput = z.infer<
  typeof searchRestaurantsInputSchema
>;
export type SearchRestaurantsOutput = z.infer<
  typeof searchRestaurantsOutputSchema
>;
export type GetMenuInput = z.infer<typeof getMenuInputSchema>;
export type GetMenuOutput = z.infer<typeof getMenuOutputSchema>;
export type AddToCartInput = z.infer<typeof addToCartInputSchema>;
export type CartOutput = z.infer<typeof cartOutputSchema>;
export type PreviewOrderInput = z.infer<typeof previewOrderInputSchema>;
export type PreviewOrderOutput = z.infer<typeof previewOrderOutputSchema>;
export type PlaceOrderInput = z.infer<typeof placeOrderInputSchema>;
export type OrderOutput = z.infer<typeof orderOutputSchema>;
