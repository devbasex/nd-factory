import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newWorld, urlOf } from "../e2e/support/local-server.ts";
import { all, one, textOf } from "./support/app-dom.ts";
import { closeTab, kindTab, panesAre, press, widen } from "./support/panels-dom.ts";
import { statusRelay } from "./support/status-relay.ts";
import { closeApp, openWorld, settle } from "./support/whole-app.tsx";

// 「ステータス」パネルを、入口・パネルの配置・端末のデータ・API の口につないだフロントの全体。中身の出し分けは status-panel.test.tsx が見る

vi.mock("../src/screens/local/relay-socket.ts", () => import("./support/status-relay.ts"));

const flag = { name: "status_panel", on: true };
const entry = () => one('[data-activity-item="status"]');
const opened = { ok: true, item: { machine_id: "mch_1", editor_id: "edt_1", relay_url: "wss://relay.example.com/x", ticket: "EXAMPLE" } };

async function open(width: number) {
  widen(width);
  const world = newWorld({ replies: { "feature_flags.get": () => ({ ok: true, item: { flags: [flag] } }), "machine_status.open": opened, "machine_status.close": { ok: true, item: { editor_id: "edt_1" } } } });
  await openWorld(urlOf(), world);
  await settle(() => void one("main .nd-chat-flow"));
  return world;
}

beforeEach(() => {
  flag.on = true;
  statusRelay.asked = [];
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("開くと測定を頼んで値を出し、開いている間だけアイコンに選択中の印が付く。ほかのタブの前後で、頼む間隔が替わる", async () => {
  await open(1280);
  await settle(() => expect(entry().getAttribute("aria-pressed")).toBe("false"));
  expect(statusRelay.asked).toEqual([]);
  await press(entry, ["click"]);
  await panesAre(["side"], ["chat"], ["status"]);
  expect(entry().getAttribute("aria-pressed")).toBe("true");
  await settle(() => expect(textOf(one('[data-panel-host="status"] [data-tile="cpu"]'))).toContain("42%"));
  const pace = () => textOf(one('[data-part="status-pace"]'));
  expect(pace()).toContain("10 秒ごと");
  await press(kindTab("chat"));
  await settle(() => expect(pace()).toContain("30 分ごと"));
  await press(kindTab("status"));
  await settle(() => expect(pace()).toContain("10 秒ごと"));
  await closeTab(kindTab("status"));
  await settle(() => expect(entry().getAttribute("aria-pressed")).toBe("false"));
});

it("640 px 未満のページにも、同じカードが出る", async () => {
  await open(390);
  await press(() => one(".nd-account > button"), ["click"]);
  await press(() => one('[data-account="status"]'), ["click"]);
  await settle(() => expect(textOf(one('[data-page="status"] article [data-tile="cpu"]'))).toContain("42%"));
  expect(all('[data-page="status"] details')).toHaveLength(1);
});

it("トグルが Off になると、パネルも入口も消え、頼まなくなる", async () => {
  await open(1280);
  await press(entry, ["click"]);
  await settle(() => expect(statusRelay.asked).toHaveLength(1));
  flag.on = false;
  act(() => void window.dispatchEvent(new Event("focus")));
  await settle(() => expect(all('[data-activity-item="status"], [data-panel-host="status"]')).toEqual([]));
});
