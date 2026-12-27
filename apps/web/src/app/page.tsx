import { redirect } from "next/navigation";
import { GenieWorkspace } from "@/components/GenieWorkspace";
import {
  ApiRequestError,
  serverApi,
  type Cart,
  type MeResponse,
} from "@/lib/api-client";
import { getSessionToken } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const token = await getSessionToken();
  if (!token) redirect("/login");

  let me: MeResponse;
  let cart: Cart;
  try {
    [me, cart] = await Promise.all([
      serverApi<MeResponse>("/api/me", { token }),
      serverApi<Cart>("/api/cart", { token }),
    ]);
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      redirect("/login");
    }
    throw error;
  }

  if (!me.profile.city || !me.profile.address_line) {
    redirect("/profile");
  }

  return (
    <GenieWorkspace
      initialUser={me.user}
      initialProfile={me.profile}
      initialCart={cart}
    />
  );
}
