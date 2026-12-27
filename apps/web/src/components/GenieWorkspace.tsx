"use client";

import {
  AlertCircle,
  Leaf,
  LoaderCircle,
  LogOut,
  MapPin,
  SlidersHorizontal,
  Sparkles,
  UserRound,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { CartPanel } from "@/components/CartPanel";
import { ChatPanel } from "@/components/ChatPanel";
import { Button } from "@/components/ui/button";
import {
  ApiRequestError,
  errorMessageFor,
  formatInr,
  proxyJson,
  type Cart,
  type Profile,
  type User,
} from "@/lib/api-client";

interface GenieWorkspaceProps {
  initialUser: User;
  initialProfile: Profile;
  initialCart: Cart;
}

export function GenieWorkspace({
  initialUser,
  initialProfile,
  initialCart,
}: GenieWorkspaceProps) {
  const router = useRouter();
  const [cart, setCart] = useState<Cart>(initialCart);
  const [cartBusy, setCartBusy] = useState(false);
  const [cartError, setCartError] = useState<string | null>(null);
  const [activePreviewId, setActivePreviewId] = useState<string | null>(null);
  const [stalePreviewId, setStalePreviewId] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const profile = initialProfile;

  const handlePreviewActive = useCallback((confirmationId: string | null) => {
    setActivePreviewId(confirmationId);
    setStalePreviewId((current) =>
      confirmationId !== null && current !== null && current !== confirmationId
        ? null
        : current,
    );
  }, []);

  const refetchCart = useCallback(async () => {
    try {
      const fresh = await proxyJson<Cart>("/cart");
      setCart(fresh);
      setCartError(null);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) {
        router.replace("/login");
        router.refresh();
        return;
      }
      setCartError(errorMessageFor(error));
    }
  }, [router]);

  async function mutateCart(
    mutation: () => Promise<Cart>,
    fallbackMessage: string,
  ) {
    if (cartBusy) return;
    if (activePreviewId) setStalePreviewId(activePreviewId);
    setCartBusy(true);
    setCartError(null);
    try {
      const updated = await mutation();
      setCart(updated);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) {
        router.replace("/login");
        router.refresh();
        return;
      }
      setCartError(errorMessageFor(error) || fallbackMessage);
    } finally {
      setCartBusy(false);
    }
  }

  function handleSetQuantity(dishId: string, quantity: number) {
    const clamped = Math.max(1, Math.min(20, Math.round(quantity)));
    void mutateCart(
      () =>
        proxyJson<Cart>("/cart/items", {
          method: "POST",
          body: { dish_id: dishId, quantity: clamped, mode: "set" },
        }),
      "Could not update the cart.",
    );
  }

  function handleClearCart() {
    void mutateCart(
      () => proxyJson<Cart>("/cart", { method: "DELETE" }),
      "Could not clear the cart.",
    );
  }

  async function handleLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      setLoggingOut(false);
      return;
    }
    router.replace("/login");
    router.refresh();
  }

  const dietaryLabel =
    profile.diet.charAt(0).toUpperCase() + profile.diet.slice(1);
  const allergenLabel =
    profile.allergens.length > 0
      ? profile.allergens.join(", ")
      : "No allergens";
  const stale = stalePreviewId !== null && stalePreviewId === activePreviewId;

  return (
    <main className="mx-auto w-full max-w-[1440px] px-4 py-4 sm:px-6 sm:py-6 lg:px-8">
      <div className="space-y-4">
        <header className="glass-panel rounded-2xl px-4 py-3.5 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl border border-white/15 bg-white text-black shadow-[0_0_32px_-10px_rgba(255,255,255,0.85)]">
                <Sparkles className="size-4" />
              </span>
              <div className="min-w-0">
                <h1 className="truncate text-base font-semibold tracking-tight sm:text-lg">
                  Twiggy Genie
                </h1>
                <p className="flex items-center gap-1.5 truncate text-[11px] text-white/40">
                  <UserRound className="size-3 shrink-0" />
                  <span className="truncate">
                    {initialUser.name?.trim() || initialUser.email}
                  </span>
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <Button
                asChild
                variant="outline"
                size="sm"
                className="h-8 rounded-xl border-white/12 bg-white/[0.03] text-white/75 hover:bg-white/[0.08] hover:text-white"
              >
                <Link href="/profile">
                  <SlidersHorizontal className="size-3.5" />
                  Profile
                </Link>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={loggingOut}
                onClick={handleLogout}
                aria-label="Log out"
                className="h-8 rounded-xl text-white/60 hover:bg-white/[0.06] hover:text-white"
              >
                {loggingOut ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <LogOut className="size-3.5" />
                )}
                <span className="hidden sm:inline">Log out</span>
              </Button>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/[0.07] pt-3">
            <span className="glass-chip inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] text-white/65">
              <MapPin className="size-3 shrink-0 text-white/40" />
              <span className="break-words">{profile.city ?? "City not set"}</span>
            </span>
            <span className="glass-chip inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] text-white/65">
              <Leaf className="size-3 shrink-0 text-white/40" />
              <span>{dietaryLabel}</span>
            </span>
            <span className="glass-chip inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] text-white/65">
              <AlertCircle className="size-3 shrink-0 text-white/40" />
              <span className="break-words">{allergenLabel}</span>
            </span>
            <span className="glass-chip inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] text-white/65">
              <Wallet className="size-3 shrink-0 text-white/40" />
              <span>{formatInr(profile.default_budget_inr)} budget</span>
            </span>
          </div>
        </header>

        <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-5">
          <div className="min-w-0">
            <ChatPanel
              stalePreviewId={stalePreviewId}
              onPreviewActive={handlePreviewActive}
              onTurnComplete={refetchCart}
            />
          </div>
          <div className="min-w-0 lg:sticky lg:top-6 lg:self-start">
            <CartPanel
              cart={cart}
              busy={cartBusy}
              error={cartError}
              stale={stale}
              onSetQuantity={handleSetQuantity}
              onClear={handleClearCart}
            />
          </div>
        </div>

        <p className="pb-2 text-center text-[10px] leading-relaxed text-white/25">
          Orders are cash on delivery. Every cart edit resets the current preview
          so you always confirm fresh totals.
        </p>
      </div>
    </main>
  );
}
