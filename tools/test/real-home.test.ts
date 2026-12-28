import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import unit from "../../vitest.config.ts";
import integration from "../../vitest.integration.config.ts";
import { watchHome } from "./support/real-home.ts";
import { useTempTree, write } from "./support/temp-tree.ts";

const RUNTIME = ".local/state/nd-runtime/nd-runtime.mjs";
const STATE = ".local/state/nd-runtime/state.json";
const SETTINGS = ".claude/settings.json";

const { makeTree } = useTempTree("real-home-");

describe("本物のホームの見張り（#2104）", () => {
  it("変わらなければ投げない。見張らないファイルが変わっても投げない", () => {
    const home = makeTree({ [RUNTIME]: "// runtime", [SETTINGS]: "{}" });
    const check = watchHome(home);
    write(home, ".claude/history.jsonl", "{}");
    expect(check).not.toThrow();
  });

  it.each([RUNTIME, SETTINGS])("%s の中身が変わるか、消えるか、増えると、そのパスを添えて投げる", (path) => {
    const home = makeTree({ [RUNTIME]: "// runtime", [SETTINGS]: "{}" });
    const changed = watchHome(home);
    write(home, path, "export {};\n");
    expect(changed).toThrow(join(home, path));

    const removed = watchHome(home);
    rmSync(join(home, path));
    expect(removed).toThrow(join(home, path));

    const added = watchHome(home);
    write(home, path, "// new");
    expect(added).toThrow(join(home, path));
  });

  it("置き場が無い所から作られたファイルも、状態のファイルを含めて見つける", () => {
    const home = makeTree({});
    mkdirSync(dirname(join(home, SETTINGS)));
    const check = watchHome(home);
    write(home, STATE, "{}");
    expect(check).toThrow(join(home, STATE));
  });

  it("登録した PC では、常駐の nd ランタイムが書く状態を数えず、配布物は見張る", () => {
    const home = makeTree({ [RUNTIME]: "// runtime", [STATE]: "{}" });
    const check = watchHome(home);
    write(home, STATE, '{"changed":true}');
    write(home, ".local/state/nd-runtime/runtime-status.json", "{}");
    expect(check).not.toThrow();
    write(home, RUNTIME, "export {};\n");
    expect(check).toThrow(join(home, RUNTIME));
  });

  // e2e の設定は apps/web/test/e2e-real-home.test.ts が見る
  it.each([
    ["単体テスト", unit.test?.globalSetup],
    ["結合テスト", integration.test?.globalSetup],
  ])("%s の準備に入っている", (_name, globalSetup) => {
    expect([globalSetup].flat()[0]).toMatch(/tools\/test\/support\/real-home\.ts$/);
  });
});
