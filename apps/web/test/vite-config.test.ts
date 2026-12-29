import { serviceVersion } from "@nd-factory/contracts/git-version";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../vite.config.ts";

// 番号は反映のときに config.json へ書く。ビルドに埋めると、番号だけが変わる反映でも配布物の中身が変わる（#3071）
describe("フロントのビルドの設定", () => {
  it.each(["production", "dummy"])("%s のビルドに、サービスのバージョンもコミットの番号も埋めない", (mode) => {
    const [version = "", commit = ""] = serviceVersion(join(import.meta.dirname, "../../..")).split("+");
    const { define } = config({ mode, command: "build" });
    const embedded = JSON.stringify(define ?? {});
    expect(embedded).not.toContain(version);
    expect(embedded).not.toContain(commit);
  });
});
