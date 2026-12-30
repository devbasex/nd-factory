import { afterEach, describe, expect, it } from "vitest";
import { firstSetupState } from "../e2e/support/first-setup.ts";
import type { DeviceView } from "../src/app/device-view.ts";
import { closeApp, openApp, openWorld, settle } from "./support/whole-app.tsx";

// フロントの全体を描くテストの土台（support/whole-app.tsx）。前のテストで閉じたページの処理が、次のテストのページにも、テストの環境の片付けの後にも漏れないこと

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

describe("閉じたページが送っていた書き込み", () => {
  const CREATE = "machine_registrations.create";

  it("応答が遅れても、結果が届いてから閉じ終えるので、テストの環境の片付けの後に未処理のエラーを出さない", async () => {
    const world = await firstSetupState();
    const reply = world.replies[CREATE];
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    world.replies[CREATE] = () => answered.then(() => reply);
    // PC のステップは、開いたときに登録の作成を自動で送る
    await openWorld("/setup", world, { samples: false });
    await settle(() => expect(world.calls.map(({ name }) => name)).toContain(CREATE));

    const errors: unknown[] = [];
    const caught = (error: unknown) => void errors.push(error);
    const shownWindow = Object.getOwnPropertyDescriptor(globalThis, "window")!;
    process.on("unhandledRejection", caught);
    try {
      // 閉じ終えたら、jsdom の片付けと同じく window を外す。応答は、待たずに閉じ終える closeApp なら window が消えた後に届く
      const tornDown = closeApp().then(() => Reflect.deleteProperty(globalThis, "window"));
      await new Promise((resolve) => setTimeout(resolve, 100));
      answer();
      await tornDown;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      Object.defineProperty(globalThis, "window", shownWindow);
      process.off("unhandledRejection", caught);
    }
    expect(errors).toEqual([]);
  });
});
