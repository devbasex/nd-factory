// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { describe, expect, it } from "vitest";
import { ja } from "../src/i18n/messages.generated.ts";
import { OPERATION_CLASSES } from "../src/offline/operation-classes.ts";
import { PRESS_CHECKS } from "../src/screens/shared/press-check.ts";

// 照合できない間の押下の 3 つの扱い（press-check.ts。#688）。フロントが送る冪等キーつきの操作は、どれも 3 つのどれかに入る

const keyed = new Set(OPERATIONS.filter((op) => op.idempotencyKey).map((op) => op.name as string));
// フロントが送る書き込みの操作（操作の 3 つの区分の表に載る操作）
const screenOps = Object.keys(OPERATION_CLASSES);

describe("照合できない間の押下の扱いの表", () => {
  it("フロントが送る冪等キーつきの操作は、どれも 3 つの扱いのどれかに入る", () => {
    const missing = screenOps.filter((name) => keyed.has(name) && PRESS_CHECKS[name] === undefined);
    expect(missing).toEqual([]);
    for (const check of Object.values(PRESS_CHECKS)) expect(["repeatable", "list", "ask"]).toContain(check.kind);
  });

  it("冪等キーを持たない操作と、フロントが送らない操作を表に置かない", () => {
    const extra = Object.keys(PRESS_CHECKS).filter((name) => !keyed.has(name) || !screenOps.includes(name));
    expect(extra).toEqual([]);
  });

  it("聞く操作は、何が 2 回起きるかの文言を持つ", () => {
    const twice = ja.write.check.twice as Record<string, string>;
    for (const check of Object.values(PRESS_CHECKS)) {
      if (check.kind !== "ask") continue;
      const leaf = check.twice.replace("write.check.twice.", "");
      expect(twice[leaf], check.twice).toMatch(/2 (回|つ)/);
    }
  });
});

// 前のダイアログ（「端末のデータを使えず、二重に届かないかを確かめられません」）は、どのページからも出ない
describe("前のダイアログの文言", () => {
  const SRC = resolve(import.meta.dirname, "../src");
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sources(path);
      return /\.(tsx?|json)$/.test(entry.name) ? [path] : [];
    });

  it("文言のキー write.blind を持たず、どのソースも使わない", () => {
    expect(Object.keys(ja.write)).not.toContain("blind");
    expect(sources(SRC).filter((path) => readFileSync(path, "utf8").includes("write.blind"))).toEqual([]);
  });

  it("聞く文言に、内側の言葉（端末のデータ・二重に届く）を使わない", () => {
    expect(JSON.stringify(ja.write.check)).not.toMatch(/端末のデータ|二重に届/);
  });
});
