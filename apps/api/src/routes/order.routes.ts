import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as RouterType,
} from "express";
import { z } from "zod";
import {
  cancelOrderBodySchema,
  placeOrderInputSchema,
  previewOrderInputSchema,
} from "@twiggy/shared";
import { requireAuth } from "../middleware/auth.js";
import { orderService } from "../services/order.service.js";

const listOrdersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});

export const orderRouter: RouterType = Router();

orderRouter.use(requireAuth);

/**
 * @desc Validate the active cart and issue a 10-minute confirmation preview
 * @input JSON body { budget_inr?, avoid_allergens? } with bearer auth
 * @response 200 Preview payload containing confirmation_id and reconfirm flags
 */
orderRouter.post(
  "/preview",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = previewOrderInputSchema.parse(req.body ?? {});
      const preview = await orderService.previewOrder(
        req.user!.id,
        req.profile!,
        body,
      );
      res.status(200).json(preview);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * @desc Place an order from a valid unexpired confirmation_id (idempotent on replay)
 * @input JSON body { confirmation_id, reconfirm? } with bearer auth
 * @response 201 Order on creation, 200 Order on idempotent replay
 */
orderRouter.post(
  "/",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = placeOrderInputSchema.parse(req.body ?? {});
      const { order, replayed } = await orderService.placeOrder(
        req.user!.id,
        req.profile!,
        body,
      );
      res.status(replayed ? 200 : 201).json(order);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * @desc List recent orders for the authenticated user
 * @input Optional query param limit (1..50, default 20)
 * @response 200 { orders: Order[] }
 */
orderRouter.get(
  "/",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = listOrdersQuerySchema.parse(req.query);
      const result = await orderService.listOrders(req.user!.id, query.limit);
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * @desc Fetch and lazily advance a single order owned by the authenticated user
 * @input Path param id (order UUID) with bearer auth
 * @response 200 Order with status_history, remaining_eta_min, and cancellable flag
 */
orderRouter.get(
  "/:id",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const order = await orderService.trackOrder(
        req.user!.id,
        String(req.params.id),
      );
      res.status(200).json(order);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * @desc Cancel an order owned by the authenticated user while PLACED or ACCEPTED
 * @input Path param id (order UUID) and optional JSON body { reason? }
 * @response 200 Cancelled Order
 */
orderRouter.post(
  "/:id/cancel",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = cancelOrderBodySchema.parse(req.body ?? {});
      const order = await orderService.cancelOrder(
        req.user!.id,
        String(req.params.id),
        body.reason,
      );
      res.status(200).json(order);
    } catch (error) {
      next(error);
    }
  },
);
