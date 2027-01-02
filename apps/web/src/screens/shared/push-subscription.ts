import type { DestinationRow } from "@nd-factory/contracts/rows/notices";
import { useEffect } from "react";
import { APP_WINDOW_MEDIA } from "../../app/app-window.ts";
import { browserEnvironment, browserName } from "../../app/browser-environment.ts";
import type { RouteClient } from "../../app/operations.ts";

// この端末の Web Push の購読と、その通知先に書く端末の種類（docs/nd-factory/mfa-phone.md の「知らせる先」）と環境（docs/nd-factory/detail/decisions.md の「通知先」）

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

/** 通知先に書く、自動の名前のもとになるこの端末の環境。OS もブラウザーも見分けられなければ書かない */
export function destinationEnvironmentHere(): DestinationRow["environment"] {
  const { os } = browserEnvironment();
  const app = window.matchMedia?.(APP_WINDOW_MEDIA).matches ?? false;
  // iPhone と iPad でホームに追加したアプリは Safari の仕組みで動くが、userAgent に「Safari」を含まない
  const browser = browserName() ?? (os === "ios" && app ? "Safari" : null);
  return os === null && browser === null ? undefined : { os, browser, app };
}

// この端末の購読の通知先に端末の種類か環境が無ければ、無いものだけを書き足す。本人が付けた名前には触れない
async function fillDestination(client: RouteClient<"R14">): Promise<void> {
  const device = destinationDeviceHere();
  const environment = destinationEnvironmentHere();
  const here = device === undefined && environment === undefined ? null : await fingerprintHere();
  if (here === null) return;
  const reply = await client.call("notification_targets.list", [{}]);
  const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
  const own = first?.ok === true ? first.items.find((row) => row.fingerprint === here) : undefined;
  if (own === undefined) return;
  const missing = { ...(own.device === null && device !== undefined ? { device } : {}), ...(own.environment === null && environment !== undefined ? { environment } : {}) };
  if (Object.keys(missing).length > 0) await client.call("notification_targets.update", [{ destination_id: own.destination_id, ...missing }]);
}

/** 端末の種類か環境を持たない前からの通知先に、その端末で nd-factory を開いたときに書き足す。書けなければ、次に開いたときに試す */
export function useDestinationFill(client: RouteClient<"R14">, online: boolean): void {
  useEffect(() => {
    if (online) void fillDestination(client).catch(() => {});
  }, [client, online]);
}
