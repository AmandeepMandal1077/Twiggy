import { Router, type Router as RouterType } from "express";
import { addToCartInputSchema } from "@twiggy/shared";
import { requireAuth } from "../middleware/auth.js";
import { cartService } from "../services/cart.service.js";

export const cartRouter: RouterType = Router();

cartRouter.get("/api/cart", requireAuth, async (req, res, next) => {
  try {
    const cart = await cartService.getCart(req.user!.id, req.profile!);
    res.status(200).json(cart);
  } catch (err) {
    next(err);
  }
});

cartRouter.post("/api/cart/items", requireAuth, async (req, res, next) => {
  try {
    const parsed = addToCartInputSchema.parse(req.body);
    const cart = await cartService.addOrUpdateItem(
      req.user!.id,
      req.profile!,
      parsed,
    );
    res.status(200).json(cart);
  } catch (err) {
    next(err);
  }
});

cartRouter.delete(
  "/api/cart/items/:dishId",
  requireAuth,
  async (req, res, next) => {
    try {
      const cart = await cartService.removeItem(
        req.user!.id,
        req.profile!,
        String(req.params.dishId),
      );
      res.status(200).json(cart);
    } catch (err) {
      next(err);
    }
  },
);

cartRouter.delete("/api/cart", requireAuth, async (req, res, next) => {
  try {
    const cart = await cartService.clearCart(req.user!.id, req.profile!);
    res.status(200).json(cart);
  } catch (err) {
    next(err);
  }
});
