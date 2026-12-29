import { afterEach, describe, expect, it } from "vitest";
import type { DeviceView } from "../src/app/device-view.ts";
import { closeApp, openApp, settle } from "./support/whole-app.tsx";

// フロントの全体を描くテストの土台（support/whole-app.tsx）。前のテストで閉じたページの処理が、次のテストのページへ漏れないこと

const LOST = "prj_01935b4e-7c2a-7d10-8f3e-00000000a301";
const generation = () => window.localStorage.getItem("nd-authz-gen");

/** ページを開き、その端末のデータの口を返す */
async function openDevice(): Promise<DeviceView["screen"]> {
  let view: DeviceView | undefined;
  await openApp("/", ({ offlineData }) => ({ offlineData: { open: async (api) => (view = await offlineData!.open(api)) } }));
  await settle(() => expect(view).toBeDefined());
  return view!.screen;
}

describe("閉じたページが遅れて受けた 404", () => {
  afterEach(closeApp);

  it("開いている間は、失効の世代を進める", async () => {
    const device = await openDevice();
    await device.deny((await device.begin())!, LOST);
    expect(generation()).toBe("1");
  });

  it("書いている最中に閉じても、次のページの失効の世代を進めない", async () => {
    const device = await openDevice();
    const late = device.deny((await device.begin())!, LOST).catch(() => null);
    await closeApp();
    await openApp("/");
    await late;
    expect(generation()).toBeNull();
  });

  it("次のページを開いた後に受けても、失効の世代を進めない", async () => {
    const device = await openDevice();
    const ticket = (await device.begin())!;
    await closeApp();
    await openApp("/");
    await device.deny(ticket, LOST).catch(() => null);
    expect(generation()).toBeNull();
  });
});
