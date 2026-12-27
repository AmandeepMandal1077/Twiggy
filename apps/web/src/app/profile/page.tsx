import { redirect } from "next/navigation";
import { ProfileForm } from "@/components/ProfileForm";
import { ApiRequestError, serverApi, type MeResponse } from "@/lib/api-client";
import { getSessionToken } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function ProfilePage() {
  const token = await getSessionToken();
  if (!token) redirect("/login");

  let me: MeResponse;
  try {
    me = await serverApi<MeResponse>("/api/me", { token });
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      redirect("/login");
    }
    throw error;
  }

  return <ProfileForm user={me.user} profile={me.profile} />;
}
