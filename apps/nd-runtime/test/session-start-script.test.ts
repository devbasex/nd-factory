import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { placeFakeSleep } from "./fixtures/fake-sleep.ts";

// 会話を起こす手順（session.sh の start）が、会話の始まりを確かめて返すか（#2802。docs/nd-factory/detail/machine-conversations.md の「始まらない会話の起こし直し」）。
// 偽物の ndf は、起こすたびに launches の次の行に従う: begin は hook の代わりにセッションファイルを書き、stuck は中継だけが動いたままにし、exit は中継が終わる

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const SES = "ses_0190a0b0-0000-7000-8000-000000000001";
const TALK = "0190a0b0-0000-7000-8000-000000000001";
/** 手順を続けて打つテストは、負荷の高い所で既定の 5 秒に収まらない */
const RUN_TIMEOUT_MS = 30_000;

let root: string;
const at = (...names: string[]): string => join(root, ...names);
const text = async (name: string): Promise<string> => await readFile(at(name), "utf8").catch(() => "");
const sessionFile = (name: string): string => at(`relay/${SES}/sessions/${name}.json`);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-start-"));
  for (const dir of ["bin", "image", "home", "work/.nd", "work/web", `relay/${SES}/sessions`]) await mkdir(at(dir), { recursive: true });
  await writeFile(
    at("bin/ndf"),
    `#!/bin/bash
case "$*" in
"--version") echo "ndf 12.20.0" ;;
"supervisor --status") echo '{"metrics":{"state":null,"repos":[],"runner":null},"items":[]}' ;;
"run --status") echo '{"items":[]}' ;;
"relay ls") cat "${root}/relay.json" ;;
"relay account list") echo '{"items":[{}]}' ;;
"relay stop session") echo stop >> "${root}/log"; echo '{"items":[{"name":"session","running":false,"session_id":"${TALK}"}]}' > "${root}/relay.json" ;;
"relay spawn --name session "*)
  how=$(head -n 1 "${root}/launches"); sed -i 1d "${root}/launches"
  echo "$how" >> "${root}/log"
  echo '{"items":[{"name":"session","running":true,"session_id":"${TALK}"}]}' > "${root}/relay.json"
  [ "$how" != exit ] || cat "${root}/ended.json" > "${root}/relay.json"
  [ "$how" != begin ] || echo '{"role":"organizer"}' > "${sessionFile(TALK)}" ;;
esac
`,
    { mode: 0o755 },
  );
  await writeFile(at("bin/tmux"), `#!/bin/sh\ncat "${root}/screen"\n`, { mode: 0o755 });
  await placeFakeSleep(at("bin"));
  await symlink("/bin/true", at("bin/claude"));
  for (const name of ["nd-relay-container-setup.sh", "nd-runtime.mjs"]) await writeFile(at("image", name), "");
  await writeFile(at("session.sh"), (await readFile(SCRIPT, "utf8")).replaceAll("/opt/nd-session", at("image")));
  await writeFile(at("home/.claude.json"), "{}");
  await writeFile(at("screen"), "");
  await writeFile(at("relay.json"), '{"items":[]}');
  await writeFile(at("ended.json"), '{"items":[{"name":"session","running":false,"reason":null}]}');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 起こすたびのふるまいを渡して start を打ち、終わり方と、中継を起こした・止めた順を返す */
const start = async (...launches: ("begin" | "stuck" | "exit")[]): Promise<{ code: number; stdout: string; stderr: string; log: string[] }> => {
  await writeFile(at("launches"), launches.map((line) => `${line}\n`).join(""));
  await rm(at("log"), { force: true });
  const ended = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      "bash",
      [at("session.sh"), "start", SES, "acme/web"],
      { cwd: root, env: { PATH: `${at("bin")}:${env["PATH"] ?? ""}`, HOME: at("home"), ND_WORK: at("work"), ND_RELAY: at("relay"), ND_SECRETS: at("secrets"), ND_PROJECT: at("project.json"), ND_START_TRIES: "3" } },
      (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr }),
    );
  });
  return { ...ended, log: (await text("log")).split("\n").filter((line) => line !== "") };
};

describe("始まらない会話の起こし直し（#2802）", { timeout: RUN_TIMEOUT_MS }, () => {
  it("中継が動いているのに会話が始まらなければ、中継を止めて 1 回起こし直し、起こし直したことを出力に残す", async () => {
    await writeFile(at("screen"), "止まった端末\n");
    const { code, stdout, log } = await start("stuck", "begin");
    expect([code, log]).toEqual([0, ["stuck", "stop", "begin"]]);
    expect(stdout).toContain("relaunched: ");
    expect(await text("work/.nd/screen.log")).toBe("止まった端末\n");
  });

  it("中継が会話の始まる前に終わったときも、1 回起こし直す", async () => {
    expect(await start("exit", "begin")).toMatchObject({ code: 0, log: ["exit", "stop", "begin"] });
  });

  it("登録済みのアカウントがすべて利用上限で中継が終わったら、中継が残した理由とリセットの時刻を失敗の理由に書く（#3223）", async () => {
    // NDF 12.20.10 の ndf relay ls が返した文。中継が終わると端末も消えるので、端末の写しは空になる
    const reason = "起動できる登録済みのアカウントがすべて利用上限に達している（main）。いちばん早いリセットは 12-30 14:30 UTC（main）。認証の無い会話を始めずに止めた。ログインし直す必要は無い。リセットの後に同じコマンドをもう一度実行する";
    await writeFile(at("ended.json"), JSON.stringify({ items: [{ name: "session", running: false, reason }] }));
    const { code, stdout, stderr } = await start("exit", "exit");
    expect(code).toBe(14);
    expect(stdout).toContain(`relaunched: Claude Code が会話の始まる前に終わりました: ${reason}\n`);
    expect(stderr).toBe(`Claude Code が会話の始まる前に終わりました: ${reason}\n`);
  });

  it("中継が理由を残さずに終わったら、終わったことだけを書く", async () => {
    expect((await start("exit", "exit")).stderr).toBe("Claude Code が会話の始まる前に終わりました\n");
  });

  it("始まらなかった理由に、端末の表示の中身を書かない", async () => {
    await writeFile(at("screen"), "ops@example.com\n❯ 1. Yes\n  2. No\n");
    const { stdout, stderr } = await start("stuck", "stuck");
    expect(stderr).toContain("選ぶ答えを待っています");
    expect(stderr).toContain("/work/.nd/screen.log にあります");
    expect(stdout + stderr).not.toContain("ops@example.com");
  });

  it("起こし直しても始まらなければ失敗にし、もう一度打つと、動いたままの中継を止めて会話を起こす", async () => {
    const failed = await start("stuck", "stuck");
    expect([failed.code, failed.log]).toEqual([14, ["stuck", "stop", "stuck"]]);
    const again = await start("begin");
    expect([again.code, again.log]).toEqual([0, ["stop", "begin"]]);
  });

  it("会話を待っている印は、会話が始まるまで残り、始まると消える。中身は、新しい会話か再開かを表す", async () => {
    const awaiting = "work/.nd/awaiting-conversation";
    await start("stuck", "stuck");
    expect(await text(awaiting)).toBe("session-id\n");
    // 印を知らない前の版の hook が受けた会話でも残さない（偽物の ndf はセッションファイルだけを書く）
    await start("begin");
    expect(await text(awaiting)).toBe("");
    await rm(sessionFile(TALK), { force: true });
    await writeFile(at("relay.json"), '{"items":[]}');
    await mkdir(at("home/.claude/projects/web"), { recursive: true });
    await writeFile(at(`home/.claude/projects/web/${TALK}.jsonl`), "{}\n");
    await start("stuck", "stuck");
    expect(await text(awaiting)).toBe("resume\n");
  });

  it("バトラーの会話だけが動いていても、会話が始まったと数えない", async () => {
    await start("stuck", "stuck");
    await writeFile(sessionFile("0190a0b0-0000-7000-8000-0000000000b1"), JSON.stringify({ role: "butler" }));
    expect((await start("begin")).log).toEqual(["stop", "begin"]);
  });

  it("失敗の後に遅れて始まった会話は、止めずに使う", async () => {
    await start("stuck", "stuck");
    await writeFile(sessionFile(TALK), JSON.stringify({ role: "organizer" }));
    expect(await start()).toMatchObject({ code: 0, log: [] });
  });

  it("選ぶ答えを待って止まった再開の会話は、人が答えられるように残す", async () => {
    await mkdir(at("home/.claude/projects/-work-web"), { recursive: true });
    await writeFile(at(`home/.claude/projects/-work-web/${TALK}.jsonl`), "{}\n");
    await writeFile(at("screen"), "❯ 1. Yes, I trust this folder\n  2. No\n");
    expect(await start("stuck")).toMatchObject({ code: 0, log: ["stuck"] });
    expect(await start()).toMatchObject({ code: 0, log: [] });
  });
});
