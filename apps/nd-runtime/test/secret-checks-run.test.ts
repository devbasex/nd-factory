import { afterEach, describe, expect, it } from "vitest";
import type { SecretCheckOrder } from "@nd-factory/contracts/machine-endpoint";
import { secretCheckResultRequest } from "@nd-factory/contracts/machine-endpoint";
import type { CommandRunner } from "../src/command.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// ハートビートで知らされた接続の確認の依頼を、依頼のセッションのコンテナで 1 回だけ打ち、結果の種類だけを返す（docs/nd-factory/mission-scenario-checks.md の「接続の確認」）

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const SESSION = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const OTHER = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const check = (n: number, session_id: string, tool: string, name: string): SecretCheckOrder => ({ check_id: `sck_01890a5d-ac96-774b-bcce-00000000000${n}`, session_id, generation: 1, tool, name }) as SecretCheckOrder;
// 作り物の値。コマンドの出力に入っていても、どこにも出てはならない
const VALUE = "example-token-value-0001";

/** `nd-secret-check` の exec だけに答え、ほかは harness の偽の docker に渡す */
function answering(answers: Readonly<Record<string, Awaited<ReturnType<CommandRunner>> | Error>>) {
  const execs: (readonly string[])[] = [];
  const wrap =
    (docker: CommandRunner): CommandRunner =>
    async (args, opts) => {
      if (!args.some((arg) => arg.includes("nd-secret-check"))) return await docker(args, opts);
      execs.push(args);
      const answer = answers[args.at(-2) ?? ""];
      if (answer === undefined || answer instanceof Error) throw answer ?? new Error("unexpected");
      return answer;
    };
  return { execs, wrap };
}

describe("runCommand: 接続の確認", () => {
  it("依頼ごとに、そのセッションのコンテナで 1 回だけ打ち、依頼の ID と結果の種類だけを返す。値は引数・ログ・要求のどこにも出ない", async () => {
    h = await createHarness();
    const { server, io } = h;
    const { execs, wrap } = answering({
      openai: { code: 0, stdout: `${JSON.stringify({ result: "wrong_value", detail: "401" })}\n`, stderr: VALUE },
      // 入口の無い前からのコンテナ・形の違う出力・打ち切り
      npm: { code: 127, stdout: VALUE, stderr: VALUE },
      slack: { code: 0, stdout: VALUE, stderr: "" },
      redash: Object.assign(new Error(VALUE), { code: "ETIMEDOUT" }),
    });
    server.secretChecks = [check(1, SESSION, "openai", "ACME_OPENAI_KEY"), check(2, OTHER, "npm", "NPM_TOKEN"), check(3, SESSION, "slack", "SLACK_BOT_TOKEN"), check(4, SESSION, "redash", "REDASH_URL")];

    h.start({ sessionDocker: wrap(h.docker.run) });
    await h.runUntil(() => server.secretCheckResults.length === 4);
    await h.runFor(150_000, 60_000);

    const results = server.secretCheckResults.map((body) => secretCheckResultRequest.parse(body));
    expect(Object.fromEntries(results.map(({ check_id, result }) => [check_id.at(-1), result]))).toEqual({ 1: "wrong_value", 2: "unverified", 3: "unverified", 4: "unverified" });
    // 1 回だけ打ち、返すのも 1 回だけ
    expect(server.secretCheckResults).toHaveLength(4);
    expect(execs.map((args) => args.slice(-2))).toEqual([
      ["openai", "ACME_OPENAI_KEY"],
      ["npm", "NPM_TOKEN"],
      ["slack", "SLACK_BOT_TOKEN"],
      ["redash", "REDASH_URL"],
    ]);
    // コンテナの名前は、セッションの ID から決まる
    expect(new Set(execs.map((args) => args[1])).size).toBe(2);
    expect(execs[0]?.[1]).toBe(execs[2]?.[1]);
    const seen = JSON.stringify([execs, server.secretCheckResults, io.out, io.err]);
    expect(seen).not.toContain(VALUE);
    expect(JSON.stringify([io.out, io.err])).not.toContain("ACME_OPENAI_KEY");
  });

  it("依頼があると知らされなければ、受け取りにも行かず、何も打たない（フィーチャートグルが Off なら、API が知らせない）", async () => {
    h = await createHarness();
    const { execs, wrap } = answering({});
    h.start({ sessionDocker: wrap(h.docker.run) });
    await h.runFor(150_000, 60_000);
    expect(h.server.paths.filter((path) => path.includes("secret_checks"))).toEqual([]);
    expect(execs).toEqual([]);
  });
});
