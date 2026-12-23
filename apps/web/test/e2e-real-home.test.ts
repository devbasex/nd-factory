import { expect, it } from "vitest";
import e2e from "../playwright.config.ts";
import screens from "../playwright.screens.config.ts";
import speed from "../playwright.speed.config.ts";

it.each([
  ["e2e", e2e],
  ["表示の速さの e2e", speed],
  ["スクリーンショットの比べ", screens],
])("%s は、本物のホームの配布物と設定が変わったら落とす準備を先頭に持つ（#2104）", (_name, config) => {
  expect([config.globalSetup].flat()[0]).toBe("../../tools/test/support/real-home.ts");
});
