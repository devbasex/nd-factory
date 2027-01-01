import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { RESTART_ASK_SOURCE } from "@nd-factory/contracts/ndf-run";
import { stopLeft } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { placeFakeSleep } from "./fixtures/fake-sleep.ts";

// 停止と再開の手順（session.sh の stop と start）を、リポジトリ 2 つ（主の web とサブの tools）の作業場所で、偽物の ndf を使って続けて打つ
// （#2450。docs/nd-factory/detail/session-restarts.md の「再開した会話に続きを始めさせる」）。
// ndf は、打った clone ごとの実行の一覧（<clone>.json）を答え、--stop で after-stop-<clone>.json に替え、会話を起こす引数を spawned に残す

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const SES = "ses_0190a0b0-0000-7000-8000-000000000001";
const TALK = "0190a0b0-0000-7000-8000-0000000000c1";
const AT = "2026-12-25T07:28:00+00:00";
const LATER = "2026-12-25T07:40:00+00:00";
/** 止める手順と始める手順を続けて打つテストは、負荷の高い所で既定の 5 秒に収まらない */
const RUN_TIMEOUT_MS = 30_000;
type Runs = Record<number, [result: string, updatedAt?: string]>;

let root: string;
const at = (...names: string[]): string => join(root, ...names);
const text = async (name: string): Promise<string> => await readFile(at(name), "utf8").catch(() => "");
const linesOf = async (name: string): Promise<string[]> => (await text(name)).split("\n").filter((line) => line !== "");
const recordsOf = async (name: string): Promise<unknown[]> => (await linesOf(`work/.nd/${name}`)).map((line) => JSON.parse(line) as unknown);
const items = (runs: Runs): string => JSON.stringify({ items: Object.entries(runs).map(([number, [result, updated_at = AT]]) => ({ kind: "issue", name: `#${number}`, result, updated_at })) });
const runs = async (clone: "web" | "tools", now: Runs, afterStop?: Runs): Promise<void> => {
  await writeFile(at(`${clone}.json`), items(now));
  if (afterStop !== undefined) await writeFile(at(`after-stop-${clone}.json`), items(afterStop));
};
const plan = async (state: string | null, repos: readonly string[] = [], planned: readonly object[] = []): Promise<void> =>
  await writeFile(at("supervisor.json"), JSON.stringify({ metrics: { state, repos: repos.map((name) => ({ repo: at("work", name) })), runner: { pid: 1 } }, items: planned }));
const asks = async (...sources: string[]): Promise<void> => await writeFile(at("asks.json"), JSON.stringify({ items: sources.map((source) => ({ source, state: "waiting" })) }));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-resume-"));
  for (const dir of ["bin", "image", `home/.claude/projects/-work-web`, "home/.config/nd-relay", "work/.nd", "work/web/.git", "work/tools/.git", `relay/${SES}/sessions`]) await mkdir(at(dir), { recursive: true });
  await writeFile(
    at("bin/ndf"),
    `#!/bin/bash
here=\${PWD##*/}
echo "$here: \${*:0:4}" >> "${root}/ndf.log"
case "$*" in
"--version") echo "ndf 12.12.0" ;;
"supervisor --status") cat "${root}/supervisor.json" ;;
"supervisor --pause --within "*) sed -i 's/"state":"running"/"state":"paused"/' "${root}/supervisor.json" ;;
"run --status") echo "$here \${TRACKER_KEY-none}" >> "${root}/status-keys"; cat "${root}/$here.json" ;;
"run --stop "*) echo "$here $*" >> "${root}/stopped"; [ ! -e "${root}/after-stop-$here.json" ] || cp "${root}/after-stop-$here.json" "${root}/$here.json" ;;
"run "*" --detach") echo "$here $2" >> "${root}/ran"; [ ! -e "${root}/refuse-$here" ] || { echo '{"cause":{"detail":"tmux がない"}}'; exit 1; } ;;
"ask list") cat "${root}/asks.json" ;;
"relay ls") cat "${root}/relay.json" ;;
"relay handoff --all --wait "*) echo '{"items":[{"name":"session","done":true,"handoff":"/work/web/.ndf/handoff/login.md"}]}' ;;
"relay account list") echo '{"items":[{}]}' ;;
"relay stop session") sed -i 's/"running":true/"running":false/' "${root}/relay.json" ;;
"relay spawn --name session "*) printf '%s\\0' "$@" > "${root}/spawned"; echo spawn >> "${root}/spawns"; sed -i 's/"running":false/"running":true/' "${root}/relay.json"; echo '{"role":"organizer"}' > "${root}/relay/${SES}/sessions/1.json" ;;
esac
`,
    { mode: 0o755 },
  );
  await placeFakeSleep(at("bin"));
  await symlink("/bin/true", at("bin/claude"));
  for (const name of ["nd-relay-container-setup.sh", "nd-runtime.mjs"]) await writeFile(at("image", name), "");
  // 手順が使うイメージの中の置き場を、何もしない偽物に替える
  await writeFile(at("session.sh"), (await readFile(SCRIPT, "utf8")).replaceAll("/opt/nd-session", at("image")));
  await writeFile(at("home/.claude.json"), "{}");
  await writeFile(at("home/.config/nd-relay/container-id"), `${SES}\n`);
  await writeFile(at("relay.json"), `{"items":[{"name":"session","running":true,"session_id":"${TALK}","cwd":"${at("work/web")}"}]}`);
  await writeFile(at(`home/.claude/projects/-work-web/${TALK}.jsonl`), "{}\n");
  await runs("web", {});
  await runs("tools", {});
  await plan(null);
  await asks();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const script = async (...args: string[]): Promise<string> =>
  await new Promise((resolve, reject) =>
    execFile(
      "bash",
      [at("session.sh"), ...args],
      { cwd: root, env: { PATH: `${at("bin")}:${env["PATH"] ?? ""}`, HOME: at("home"), ND_WORK: at("work"), ND_RELAY: at("relay"), ND_SECRETS: at("secrets"), ND_PROJECT: at("project.json") } },
      (error, stdout, stderr) => (error === null ? resolve(stdout) : reject(new Error(`${String(error.code)}: ${stderr}`))),
    ),
  );
const stop = async (...more: string[]): Promise<string> => await script("stop", "acme/web", "5", ...more);
const start = async (): Promise<string> => await script("start", SES, "acme/web");
/** 会話を起こした引数のうち、案内より後ろ（会話の指定と、始めの文） */
const spawned = async (): Promise<string[]> => {
  const args = (await text("spawned")).split("\0").slice(0, -1);
  return args.slice(args.findIndex((arg) => arg === "--resume" || arg === "--session-id"));
};
const leftOf = (out: string) => stopLeft.parse(JSON.parse(/^left: (.*)$/m.exec(out)?.[1] ?? "null"));

describe("再開した会話に続きを始めさせる", { timeout: RUN_TIMEOUT_MS }, () => {
  it("計画へ加えられないサブリポジトリがあっても始め、理由を残す（#3684）", async () => {
    await writeFile(at("project.json"), JSON.stringify({ consultation: false, repositories: [{ github_repo: "acme/web", primary: true }, { github_repo: "acme/tools", primary: false }] }));
    await mkdir(at("work/tools/.ndf"));
    await writeFile(at("work/tools/.ndf/release.json"), JSON.stringify({ queue: { authors: "all" } }));
    await writeFile(at("bin/gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await stop();
    await plan("running", ["web"]);
    await start();
    expect(await recordsOf("sub-problem-tools")).toMatchObject([{ repository: "acme/tools", code: "issue_authors_open" }]);
  });

  it("再起動が終わったことと、この会話の引継ぎ文書を伝える文を、会話を起こすときに 1 回だけ渡す", async () => {
    await stop();
    await start();
    const [how, talk, said, ...rest] = await spawned();
    expect([how, talk, rest]).toEqual(["--resume", TALK, []]);
    expect(said).toContain("再起動");
    expect(said).toContain("/work/web/.ndf/handoff/login.md");
    // 止まっている間に人が送った文と、同じ作業を二重に始めさせない
    expect(said).toContain("利用者が送った文");
    // 始める手順がやり直されても、動いている会話には渡し直さない
    await start();
    expect(await linesOf("spawns")).toHaveLength(1);
  });

  it("強制で止めて引継ぎ文書の場所が分からなくても、文書の探し方を伝える", async () => {
    await stop("force");
    await start();
    expect((await spawned())[2]).toContain(at("work/web/.ndf/handoff/"));
  });

  const QUESTION = "ndf-ask:cost";
  /** 会話が止まっている様子にする。渡すかは始める手順が今の様子を読んで決めるので、止める手順は打たない */
  const stopped = async (): Promise<void> => await writeFile(at("relay.json"), (await text("relay.json")).replace('"running":true', '"running":false'));
  it.each<[string, () => Promise<unknown>]>([
    ["人の回答を待つ質問が残っているだけの会話", async () => await asks(QUESTION)],
    ["質問が残り、計画に動いているものも順番を待つものも無い会話", async () => await Promise.all([asks(QUESTION), plan("running", ["web"], [{ kind: "issue", name: "#3", repo: "/work/web", result: "asking" }])])],
    ["人が中断した計画", async () => await plan("paused", ["web"])],
    ["待機モードの会話", async () => await writeFile(at("work/.nd/standby"), "2026-12-25T07:00:00.000Z\n")],
  ])("%sには渡さない", async (_name, given) => {
    await given();
    await stopped();
    await start();
    expect(await spawned()).toEqual(["--resume", TALK]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["サブリポジトリで流していた実行がある", async () => await writeFile(at("work/.nd/runs-to-continue"), `${JSON.stringify({ name: "#7", updated_at: AT, repo: at("work/tools") })}\n`)],
    ["計画に順番を待つものがある", async () => await plan("running", ["web"], [{ kind: "issue", name: "#3", repo: "/work/web", result: "queued" }])],
    ["残っているのが再起動の確かめの質問だけ", async () => await asks(RESTART_ASK_SOURCE)],
    ["応答の途中で止めた", async () => { await writeFile(at(`relay/${SES}/sessions/${TALK}.working`), "1"); await stop(); }],
  ])("回答を待つ質問が残っていても、%sなら渡す", async (_name, given) => {
    await asks(QUESTION);
    await given();
    await stopped();
    await start();
    expect(await spawned()).toHaveLength(3);
  });
});

describe("サブリポジトリの ndf run", { timeout: RUN_TIMEOUT_MS }, () => {
  it("主とサブの同じ番号の実行を、それぞれの clone で区切り、場所を添えて残し、その clone で 1 回だけ続ける。一覧は、会話と同じシークレットを渡して読む（#2440）", async () => {
    await mkdir(at("secrets"));
    await writeFile(at("secrets/env.sh"), "export TRACKER_KEY=given\n");
    await runs("web", { 7: ["running"], 8: ["stopped_by_user"], 9: ["running"] }, { 7: ["stopped_by_user"], 8: ["stopped_by_user"], 9: ["done"] });
    await runs("tools", { 7: ["running"], 8: ["running"] }, { 7: ["stopped_by_user", LATER], 8: ["stopped_by_user", LATER] });
    const left = leftOf(await stop());
    expect((await linesOf("stopped")).sort()).toEqual(["tools run --stop 7 8", "web run --stop 7 9"]);
    const [web, tools] = [at("work/web"), at("work/tools")];
    const want = [{ name: "#7", updated_at: LATER, repo: tools }, { name: "#8", updated_at: LATER, repo: tools }, { name: "#7", updated_at: AT, repo: web }];
    expect(await recordsOf("runs-to-continue")).toEqual(want);
    expect(await recordsOf("runs-interrupted")).toEqual(want);
    expect(left).toEqual({ unpushed: [], runs: [] });
    await start();
    // 人が止めていた主リポジトリの #8 と、止まる前に終わった #9 は続けない
    expect((await linesOf("ran")).sort()).toEqual(["tools 7", "tools 8", "web 7"]);
    await start();
    expect(await linesOf("ran")).toHaveLength(3);
    expect([...new Set(await linesOf("status-keys"))].sort()).toEqual(["tools given", "web given"]);
  });

  it("上限までに区切れなかったサブリポジトリの実行を、リポジトリの名前を添えて残りに出し、落ちた後の再開で続ける", async () => {
    await runs("web", { 7: ["running"] });
    await runs("tools", { 7: ["running"] });
    expect(leftOf(await stop())).toEqual({ unpushed: [], runs: [7], sub_runs: [{ repository: "tools", issue: 7 }] });
    await runs("web", { 7: ["done"] });
    await runs("tools", { 7: ["lost"] });
    await start();
    expect(await linesOf("ran")).toEqual(["tools 7"]);
  });

  it("計画が流す実行は、同じ番号の計画の外の実行と取り違えずに、区切りから除く", async () => {
    await plan("running", ["web", "tools"], [{ kind: "issue", name: "#7", repo: at("work/tools"), result: "running" }]);
    await runs("web", { 7: ["running"] }, { 7: ["stopped_by_user"] });
    await runs("tools", { 7: ["running"] });
    await stop();
    expect(await linesOf("stopped")).toEqual(["web run --stop 7"]);
  });

  it("順番待ちに戻せず一覧にも無い実行の理由を、clone の場所を添えて残し、後で始まったら、その clone の分だけを消す（#2471）", async () => {
    for (const clone of ["web", "tools"] as const) {
      await runs(clone, { 9: ["queued"] });
      await writeFile(at(`refuse-${clone}`), "");
    }
    await stop();
    for (const clone of ["web", "tools"] as const) await runs(clone, {});
    await start();
    const [web, tools] = ["web", "tools"].map((clone) => ({ name: "#9", updated_at: AT, repo: at("work", clone), problem: "tmux がない" }));
    expect(await recordsOf("runs-interrupted")).toEqual(expect.arrayContaining([web, tools]));
    // 「続きから実行」も始められなければ残り、始まれば消える
    await expect(script("run", "acme/web", "9")).rejects.toThrow("tmux がない");
    expect(await recordsOf("runs-interrupted")).toHaveLength(2);
    await rm(at("refuse-web"));
    await script("run", "acme/web", "9");
    expect(await recordsOf("runs-interrupted")).toEqual([tools]);
    // 次の再開で待ちに戻せたときも消える
    await rm(at("refuse-tools"));
    await runs("tools", { 9: ["queued"] });
    await stop();
    await runs("tools", {});
    await start();
    expect((await linesOf("ran")).at(-1)).toBe("tools 9");
    expect(await recordsOf("runs-interrupted")).toEqual([]);
  });

  it("前の版が残した、場所の無い記録は、主リポジトリのものとして続ける", async () => {
    for (const clone of ["web", "tools"] as const) await runs(clone, { 5: ["stopped_by_user"], 6: ["lost"] });
    await writeFile(at("work/.nd/runs-to-continue"), `${JSON.stringify({ name: "#5", updated_at: AT })}\n`);
    await writeFile(at("work/.nd/runs-stopping"), '{"name":"#6"}\n');
    await writeFile(at("work/.nd/runs-queued"), `${JSON.stringify({ name: "#9", updated_at: AT })}\n`);
    await start();
    expect((await linesOf("ran")).sort()).toEqual(["web 5", "web 6", "web 9"]);
  });
});
