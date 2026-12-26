import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import type { SessionPlace } from "../src/session-approvals.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// 計画に無い自分の Issue / チケットを読む頼みを、ハートビートで受けて返すまで（#2615）。読む中身は own-issues.test.ts が確かめる

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as SessionPlace["container_id"];
const READ = "01890a5d-ac96-774b-bcce-0000000000d1";
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

describe("runCommand: 計画に無い自分の Issue / チケット", () => {
  it("ハートビートの応答の頼みを読み、次の間隔を待たずに結果を返す", async () => {
    const issues = { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ number: 21, title: "作業", updatedAt: "2026-12-09T00:00:00Z" }] };
    const docker: CommandRunner = async (args) => {
      const all = args.join(" ");
      if (args[0] === "version") return ok("29.0.0");
      if (args[0] === "ps") return ok(`${SES} running`);
      if (args[0] !== "exec") return { code: 1, stdout: "", stderr: "No such volume" };
      if (all.includes("graphql")) return ok(JSON.stringify({ data: { viewer: { databaseId: 1001, login: "mika" }, r0: { issues } } }));
      if (all.includes("config get user")) return ok("mika\n");
      if (all.includes("planned-$p")) return ok("/work/web\thttps://github.com/acme/web.git\t\t\n");
      if (all.includes("--status")) return ok(JSON.stringify({ items: [], metrics: { status_version: 1, repos: [{ repo: "/work/web", outside_why: { scope: [21] } }] } }));
      // 渡したシークレットは無い
      if (all.includes("test ! -e")) return ok("");
      return ok("web");
    };
    h = await createHarness({ server: { interval: 60 } });
    h.server.ownIssuesWanted = [{ session_id: SES, read_id: READ, github_user_ids: ["1001"], repositories: ["acme/web"] }];
    h.start({ collector: createCollectorContext(docker, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker: docker });
    const { server, clock } = h;
    const startedAt = clock.now();
    await h.runUntil(() => server.heartbeats.some(({ own_issues_results }) => own_issues_results !== undefined));
    expect(clock.now() - startedAt).toBeLessThan(60_000);
    const results = server.heartbeats.flatMap(({ own_issues_results }) => own_issues_results ?? []);
    expect(results).toMatchObject([{ session_id: SES, read_id: READ, found: { problem: null, issues: [{ github: "acme/web", number: 21, reason: "out_of_scope" }] } }]);
  }, 60_000);
});
