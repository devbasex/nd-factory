import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listOf, newWorld } from "../e2e/support/local-server.ts";
import { closeApp, openWorld, settle } from "./support/whole-app.tsx";

// 端末の種類か環境（自動の名前のもと）を持たない前からの通知先に、その端末で nd-factory を開いたときに書き足す（docs/nd-factory/mfa-phone.md の「知らせる先」、decisions.md の「通知先」）

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/acme-device";
const ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 15; Tablet) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36";
const HERE = { destination_id: "dst_01935b4e-7c2a-7d10-8f3e-00000000f201", kind: "web_push", last4: "vice", fingerprint: createHash("sha256").update(ENDPOINT).digest("hex"), device: null, environment: null, name: null, state: "active", show_details: false, digest: false, digest_hours: [9], created_at: "2026-01-01T00:00:00.000Z" };
const ENVIRONMENT = { os: "android", browser: "Chrome", app: false };
const ELSEWHERE = { ...HERE, destination_id: "dst_01935b4e-7c2a-7d10-8f3e-00000000f202", fingerprint: "b".repeat(64) };

const worldOf = (rows: readonly object[]) => newWorld({ replies: { "notification_targets.list": listOf([...rows]), "notification_targets.update": { ok: true, item: { ...HERE, device: "tablet" } } } });
const callsOf = (world: ReturnType<typeof newWorld>, name: string) => world.calls.filter((call) => call.name === name);

/** この端末の購読を持つブラウザー。null は購読が無い */
function browserWith(endpoint: string | null): void {
  const registration = { pushManager: { getSubscription: async () => (endpoint === null ? null : { endpoint }) } };
  const serviceWorker = Object.assign(new EventTarget(), { ready: Promise.resolve(registration), getRegistration: async () => registration, controller: null });
  Object.defineProperty(navigator, "serviceWorker", { value: serviceWorker, configurable: true });
}

vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => {
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", class {});
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ANDROID_TABLET);
});
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("前からある通知先の端末の種類と環境（#3514・#4301）", () => {
  it("開いた端末の通知先にだけ、種類と環境を書き足す", async () => {
    browserWith(ENDPOINT);
    const world = worldOf([ELSEWHERE, HERE]);
    await openWorld("/", world);
    await settle(() => expect(callsOf(world, "notification_targets.update").map((call) => call.item)).toEqual([{ destination_id: HERE.destination_id, device: "tablet", environment: ENVIRONMENT }]));
  });

  it("種類だけがあれば環境だけを書き足し、付けた名前は送らない", async () => {
    browserWith(ENDPOINT);
    const world = worldOf([{ ...HERE, device: "phone", name: "居間のタブレット" }]);
    await openWorld("/", world);
    await settle(() => expect(callsOf(world, "notification_targets.update").map((call) => call.item)).toEqual([{ destination_id: HERE.destination_id, environment: ENVIRONMENT }]));
  });

  it("種類と環境がもうあれば書かない", async () => {
    browserWith(ENDPOINT);
    const world = worldOf([{ ...HERE, device: "phone", environment: { ...ENVIRONMENT, app: true } }]);
    await openWorld("/", world);
    await settle(() => expect(callsOf(world, "notification_targets.list")).not.toEqual([]));
    expect(callsOf(world, "notification_targets.update")).toEqual([]);
  });
});
