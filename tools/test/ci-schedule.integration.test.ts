import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { useTempTree } from "./support/temp-tree.ts";

// 定期の回の知らせを、PATH の先頭に置いた偽の gh で通しに打つ結合テスト（#1955）。GitHub に触れない。
// 子プロセスの出力の上限（spawnSync の既定は 1 MiB）は、gh を差し替える単体テストでは見えない

const SCRIPT = resolve(fileURLToPath(import.meta.url), "../../checks/src/ci-schedule.ts");
const PREVIOUS = "a".repeat(40);
const SHA = "c".repeat(40);

/** 回の一覧に 1 MiB を超える応答を返し、書き込みの引数を隣の posted.json に残す偽の gh */
const FAKE_GH = `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const url = args.find((arg) => arg.startsWith("repos/") || arg.startsWith("search/"));
const answer = () => {
  if (url.includes("/jobs?")) return { jobs: [{ name: "e2e-shard (8)", conclusion: "cancelled" }] };
  if (url.includes("/runs?")) return { workflow_runs: [{ event: "schedule", head_sha: "${PREVIOUS}", padding: "x".repeat(2 * 1024 * 1024) }] };
  if (url.startsWith("search/issues")) return { items: [] };
  writeFileSync(__dirname + "/posted.json", JSON.stringify(args));
  return { number: 77 };
};
process.stdout.write(JSON.stringify(answer()));
`;

const { makeTree } = useTempTree("ci-schedule-");

describe("ci-schedule.ts notify", () => {
  it("gh の応答が 1 MiB を超えても最後まで読み、知らせの Issue を書く", () => {
    const bin = makeTree({ gh: FAKE_GH });
    chmodSync(join(bin, "gh"), 0o755);
    const got = spawnSync(process.execPath, [SCRIPT, "notify", "acme/nd-factory", "4242", SHA, "main", "https://github.com"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
    });
    expect(got.stderr).toBe("");
    expect(got.stdout).toBe("issue #77 に書いた\n");
    const body = (JSON.parse(readFileSync(join(bin, "posted.json"), "utf8")) as string[]).find((arg) => arg.startsWith("body="));
    expect(body).toContain("e2e-shard (8)");
    expect(body).toContain(`${PREVIOUS}..${SHA}`);
  });
});
