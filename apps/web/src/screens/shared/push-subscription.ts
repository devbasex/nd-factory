import type { DestinationRow } from "@nd-factory/contracts/rows/notices";
import { useEffect } from "react";
import { browserEnvironment } from "../../app/browser-environment.ts";
import type { RouteClient } from "../../app/operations.ts";

// この端末の Web Push の購読と、その通知先に書く端末の種類（docs/nd-factory/mfa-phone.md の「知らせる先」）

// iOS は、ホームに追加した PWA の中でだけ PushManager を持つ
export const canPush = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

export const currentSubscription = async (): Promise<PushSubscription | null> => (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription()) ?? null;

// 一覧の行と比べる、この端末の購読の要約値。購読が無ければ null
export async function fingerprintHere(): Promise<string | null> {
  const subscription = canPush() ? await currentSubscription() : null;
  if (subscription === null) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(subscription.endpoint));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 通知先に書く、この端末の種類。見分けられなければ書かない */
export function destinationDeviceHere(): DestinationRow["device"] {
  const { device } = browserEnvironment();
  return device === "unknown" ? undefined : device;
}

// この端末の購読の通知先に端末の種類が無ければ、書き足す
async function fillDevice(client: RouteClient<"R14">): Promise<void> {
  const device = destinationDeviceHere();
  const here = device === undefined ? null : await fingerprintHere();
  if (here === null) return;
  const reply = await client.call("notification_targets.list", [{}]);
  const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
  const own = first?.ok === true ? first.items.find((row) => row.fingerprint === here && row.device === null) : undefined;
  if (own !== undefined) await client.call("notification_targets.update", [{ destination_id: own.destination_id, device }]);
}

/** 端末の種類を持たない前からの通知先に、その端末で nd-factory を開いたときに書き足す。書けなければ、次に開いたときに試す */
export function useDestinationDevice(client: RouteClient<"R14">, online: boolean): void {
  useEffect(() => {
    if (online) void fillDevice(client).catch(() => {});
  }, [client, online]);
}
