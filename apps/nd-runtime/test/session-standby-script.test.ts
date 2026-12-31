import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { placeFakeSleep } from "./fixtures/fake-sleep.ts";

// 待機モードの手順（session.sh の standby・wake・butler・start の一部。docs/nd-factory/detail/session-restarts.md の「待機モード」）を、偽物の ndf で打つ。
// ndf は、実行の一覧（runs.json）とスーパーバイザーの様子（supervisor.json）を答え、ほかの呼び出しを ndf.log に残す。
// オーガナイザーの中継を立てるときは、本物と同じく `claude` の入口を通し、会話が受け取った引数を talk.log に残す

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
type Ran = { code: number; out: string };

/** 切り替えた後の、まだ会話ログの無い会話の ID と、続ける引継ぎ文書 */
const HELD = "0190a0b0-0000-7000-8000-0000000000c1";
const SES = "ses_0190a0b0-0000-7000-8000-000000000001";
const DOC = "/work/web/.ndf/handoff/web.md";

let root: string;
/** ndf relay ls が答える、動いている中継。作業場所は clone */
const relayRows = async (...rows: { name: string; session_id?: string }[]) =>
  await writeFile(join(root, "relay.json"), JSON.stringify({ items: rows.map((row) => ({ running: true, cwd: join(root, "work/web"), ...row })) }));
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-standby-"));
  for (const dir of ["bin", "home", "work/.nd", "work/web"]) await mkdir(join(root, dir), { recursive: true });
  const ndf = `#!/bin/sh
echo "$*" >> "${root}/ndf.log"
case "$*" in
  "--version") echo "ndf 12.7.0" ;;
  "supervisor --status") cat "${root}/supervisor.json" ;;
  "settings schema") echo '{"items":[{"key":"queue.sub_patrols"}]}' ;;
  "settings get queue.sub_patrols") echo '{"items":[{"value":null}]}' ;;
  "run --status") cat "${root}/runs.json" ;;
  "relay ls") cat "${root}/relay.json" ;;
  "relay handoff --progress") echo '{"items":[]}' ;;
  "relay handoff --help") cat "${root}/handoff-help.txt" ;;
  "relay handoff session --switch --hold --wait "*) cat "${root}/hold.json" ;;
  "relay handoff session --wait "*) echo '{"items":[{"name":"session","done":true,"handoff":"/work/web/.ndf/handoff/web.md"}]}' ;;
  "relay handoff butler --wait "*) cat "${root}/butler.json" ;;
  "relay handoff --all --wait "*) cat "${root}/handoff.json" ;;
  "relay account list") echo '{"items":[{}]}' ;;
  "relay spawn --name session "*)
    echo '{"role":"organizer"}' > "${root}/relay/${SES}/sessions/1.json"
    while [ "$1" != -- ]; do shift; done
    shift
    ND_CLAUDE_REAL="${root}/bin/claude-real" bash "${SCRIPT}" claude claude "$@" ;;
  "supervisor --detach") printf '%s' "$NDF_CONTEXT_LIMIT" > "${root}/supervisor-limit"; [ ! -e "${root}/detach-fails" ] || { echo "計画を起こせない" >&2; exit 1; } ;;
esac
`;
  await writeFile(join(root, "bin", "ndf"), ndf, { mode: 0o755 });
  await writeFile(join(root, "bin", "claude-real"), `#!/bin/sh\necho "$*" > "${root}/talk.log"\n`, { mode: 0o755 });
  await placeFakeSleep(join(root, "bin"));
  await writeFile(join(root, "bin", "tmux"), `#!/bin/sh\necho "$*" >> "${root}/tmux.log"\n`, { mode: 0o755 });
  await writeFile(join(root, "runs.json"), '{"items":[]}');
  await relayRows({ name: "session", session_id: HELD });
  await writeFile(join(root, "handoff-help.txt"), "usage: ndf relay handoff [--all] [--switch] [--hold] [--wait WAIT] [name]\n");
  await writeFile(join(root, "hold.json"), JSON.stringify({ items: [{ name: "session", done: true, handoff: DOC }] }));
  await writeFile(join(root, "butler.json"), JSON.stringify({ items: [{ name: "butler", done: true, handoff: "/work/web/.ndf/handoff/butler-web.md" }] }));
  await writeFile(join(root, "handoff.json"), '{"status":"ok","items":[{"name":"session","done":true},{"name":"butler","done":true}]}');
  await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":[{"repo":"web"}],"state":"running"},"items":[]}');
  // 相談でないセッション（テーマが空）
  await writeFile(join(root, "work/.nd/consultation"), "  \n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = async (...args: string[]): Promise<Ran> => await runScript(SCRIPT, ...args);
const runScript = async (script: string, ...args: string[]): Promise<Ran> =>
  await new Promise((resolve) =>
    execFile("bash", [script, ...args], { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: join(root, "home"), ND_WORK: join(root, "work"), ND_RELAY: join(root, "relay"), ND_SECRETS: join(root, "secrets"), ND_PROJECT: join(root, "project.json") } }, (error, stdout, stderr) =>
      resolve({ code: error === null ? 0 : Number(error.code), out: `${stdout}${stderr}` }),
    ),
  );
const log = async (): Promise<string[]> => (await readFile(join(root, "ndf.log"), "utf8").catch(() => "")).split("\n").filter((l) => l !== "");
const exists = async (name: string): Promise<boolean> => await readFile(join(root, "work/.nd", name)).then(() => true, () => false);
const typed = async (): Promise<string[]> => (await readFile(join(root, "tmux.log"), "utf8").catch(() => "")).split("\n").filter((l) => l.includes("send-keys"));
/** 会話ログを置く（会話が入力を受けた） */
const transcript = async (id: string) => {
  await mkdir(join(root, "home/.claude/projects/-work-web"), { recursive: true });
  await writeFile(join(root, "home/.claude/projects/-work-web", `${id}.jsonl`), "{}\n");
};
const standbyAt = (out: string): string | null => out.split("\n").find((l) => l.startsWith("standby_at: "))?.slice("standby_at: ".length) ?? null;

describe("待機モードに入る（#1568）", () => {
  it("オーガナイザーは引継ぎの後に新しい会話へ切り替えて人の入力を待たせ、バトラーには引継ぎ文書を直させてから、バトラーと計画を止め、入った時刻の印を置く", async () => {
    await relayRows({ name: "session", session_id: HELD }, { name: "butler" });
    const ran = await run("standby");
    expect(ran.code).toBe(0);
    const at = standbyAt(ran.out);
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
    expect((await readFile(join(root, "work/.nd/standby"), "utf8")).trim()).toBe(at);
    const calls = await log();
    const hold = calls.indexOf("relay handoff session --switch --hold --wait 120");
    expect(hold).toBeGreaterThanOrEqual(0);
    const butler = calls.indexOf("relay handoff butler --wait 120");
    expect(butler).toBeGreaterThanOrEqual(0);
    const handoff = Math.max(hold, butler);
    // 切り替えて待たせた会話には、もう何も頼まない
    expect(calls.some((l) => l.startsWith("relay handoff session --wait") || l.startsWith("relay handoff --all"))).toBe(false);
    expect(ran.out).not.toContain("handoff_missed");
    expect(calls.indexOf("relay stop butler")).toBeGreaterThan(handoff);
    expect(calls.indexOf("supervisor --stop")).toBeGreaterThan(handoff);
    expect(calls).not.toContain("relay stop session");
    // 起こすときに計画を起こし直す印。人は中断していなかった
    expect(await exists("standby-plan")).toBe(true);
    expect(await exists("standby-paused")).toBe(false);
  });

  it("引継ぎ文書を直さなかった会話があっても入り、その名前を出す", async () => {
    await relayRows({ name: "session", session_id: HELD }, { name: "butler" });
    await writeFile(join(root, "butler.json"), '{"items":[{"name":"butler","done":false,"handoff":null}]}');
    const ran = await run("standby");
    expect(ran.code).toBe(0);
    expect(standbyAt(ran.out)).not.toBeNull();
    expect(ran.out).toContain('"handoff_missed":["butler"]');
  });

  it("引継ぎ文書は直したが上限までに切り替わらなかったオーガナイザーは、済まなかったものに入れず、頼み直さない", async () => {
    await writeFile(join(root, "hold.json"), JSON.stringify({ items: [{ name: "session", done: false, handoff: DOC }] }));
    const ran = await run("standby");
    expect(standbyAt(ran.out)).not.toBeNull();
    expect(ran.out).not.toContain("handoff_missed");
    expect(await log()).not.toContain("relay handoff session --wait 120");
  });

  it("動いている中継が古くて切り替えの頼みを受けなければ、切り替えずに引継ぎ文書だけを直させる", async () => {
    await writeFile(join(root, "hold.json"), '{"items":[{"name":"session","done":false,"handoff":null}]}');
    const ran = await run("standby");
    expect(standbyAt(ran.out)).not.toBeNull();
    expect(ran.out).not.toContain("handoff_missed");
    expect((await log()).some((l) => l.startsWith("relay handoff session --wait "))).toBe(true);
  });

  it("切り替える口の無い前の版の NDF では、すべての会話に引継ぎ文書を直させる", async () => {
    await writeFile(join(root, "handoff-help.txt"), "usage: ndf relay handoff [--all] [--wait WAIT] [name]\n");
    await writeFile(join(root, "handoff.json"), '{"status":"stopped","items":[{"name":"session","done":false},{"name":"butler","done":true}]}');
    const ran = await run("standby");
    expect(standbyAt(ran.out)).not.toBeNull();
    expect(ran.out).toContain('"handoff_missed":["session"]');
    const calls = await log();
    expect(calls).toContain("relay handoff --all --wait 120");
    expect(calls.some((l) => l.includes("--hold"))).toBe(false);
  });

  it("動いている実行か順番を待つ実行があれば、何も止めずに 3 で終わる", async () => {
    for (const result of ["running", "queued"]) {
      await writeFile(join(root, "runs.json"), JSON.stringify({ items: [{ name: "#12", result }] }));
      const ran = await run("standby");
      expect(ran.code).toBe(3);
      expect(await log()).not.toContain("supervisor --stop");
      expect(await exists("standby")).toBe(false);
    }
  });

  it("もう入っていれば何も止めず、入った時刻だけを出す。テーマの相談では入らない", async () => {
    await writeFile(join(root, "work/.nd/standby"), "2026-12-21T01:00:00.000Z\n");
    const again = await run("standby");
    expect(standbyAt(again.out)).toBe("2026-12-21T01:00:00.000Z");
    expect(await log()).toEqual([]);

    await rm(join(root, "work/.nd/standby"));
    await writeFile(join(root, "work/.nd/consultation"), "thm_1 web \n");
    const consult = await run("standby");
    expect(consult.code).toBe(0);
    expect(standbyAt(consult.out)).toBeNull();
    expect(await log()).toEqual([]);
  });
});

describe("待機モードの間のバトラー（#1568）", () => {
  it("印のある間は、ハートビートの butler がバトラーを立て直さず、入った時刻を知らせる", async () => {
    await writeFile(join(root, "work/.nd/standby"), "2026-12-21T01:00:00.000Z\n");
    await writeFile(join(root, "relay.json"), `{"items":[{"name":"session","running":true,"cwd":"${root}/work/web"}]}`);
    const ran = await run("butler");
    expect(ran.code).toBe(0);
    expect(standbyAt(ran.out)).toBe("2026-12-21T01:00:00.000Z");
    expect((await log()).some((l) => l.startsWith("relay spawn"))).toBe(false);
  });
});

describe("待機モードから戻す（#1568）", () => {
  it("印を消し、バトラーを立ててから計画を起こす", async () => {
    await run("standby");
    await rm(join(root, "ndf.log"));
    const ran = await run("wake");
    expect(ran.code).toBe(0);
    expect(await exists("standby")).toBe(false);
    const calls = await log();
    const butler = calls.findIndex((l) => l.startsWith("relay spawn --name butler"));
    expect(butler).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("supervisor --detach")).toBeGreaterThan(butler);
    // 計画が流す工程の AI の運用上限も、オーガナイザーと同じ（#1900）
    expect(await readFile(join(root, "supervisor-limit"), "utf8")).toBe("450000");
    // 人が中断していなかったので、中断を書かない
    expect(calls).not.toContain("supervisor --pause");
  });

  it("人が中断していた計画は、中断の求めを先に書いてから起こし、--resume を付けない（中断のまま）", async () => {
    await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":[{"repo":"web"}],"state":"paused"},"items":[]}');
    await run("standby");
    await rm(join(root, "ndf.log"));
    await run("wake");
    const calls = await log();
    expect(calls.indexOf("supervisor --pause")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("supervisor --detach")).toBeGreaterThan(calls.indexOf("supervisor --pause"));
    expect(calls.some((l) => l.includes("--resume"))).toBe(false);
    expect(await exists("standby-paused")).toBe(false);
  });

  it("巡回の値の無いサブリポジトリは、計画を起こす前に計画から外す（#2842）", async () => {
    await writeFile(join(root, "supervisor.json"), JSON.stringify({ metrics: { state: "running", repos: [{ repo: join(root, "work/web") }, { repo: join(root, "work/plugins") }] }, items: [] }));
    await writeFile(join(root, "project.json"), JSON.stringify({ consultation: false, repositories: [{ github_repo: "acme/web", primary: true }, { github_repo: "acme/plugins", primary: false }] }));
    await mkdir(join(root, "work/plugins/.git"), { recursive: true });
    await writeFile(join(root, "bin", "setsid"), "#!/bin/sh\n", { mode: 0o755 });
    await run("standby");
    await rm(join(root, "ndf.log"));
    expect((await run("wake")).code).toBe(0);
    const calls = await log();
    expect(calls).toContain("supervisor --leave");
    expect(calls.indexOf("supervisor --detach")).toBeGreaterThan(calls.indexOf("supervisor --leave"));
  });

  it.each([
    ["巡回の値を待つサブリポジトリがあり、5 分たっていれば、見直す（#2842）", "awaiting-patrol-plugins", 300, true],
    ["巡回の値を待つサブリポジトリがあり、見直したばかりなら、見直さない（#2842）", "awaiting-patrol-plugins", 0, false],
    ["計画へ加えられない理由の残るサブリポジトリがあり、5 分たっていれば、見直す（#3684）", "sub-problem-plugins", 300, true],
  ])("butler: %s", async (_name, file, seconds, expected) => {
    const mark = join(root, "work/.nd", file);
    await writeFile(mark, "41\n");
    const at = Date.now() / 1000 - seconds;
    await utimes(mark, at, at);
    await writeFile(join(root, "bin", "setsid"), `#!/bin/sh\necho "$*" > "${root}/setsid.log"\n`, { mode: 0o755 });
    expect((await run("butler")).code).toBe(0);
    expect((await readFile(join(root, "setsid.log"), "utf8").catch(() => "")).trim().endsWith(" sub-patrols")).toBe(expected);
  });

  it("入る前に計画が無かったセッションでは、計画を起こさない", async () => {
    await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":[],"state":null},"items":[]}');
    await run("standby");
    await rm(join(root, "ndf.log"));
    await run("wake");
    expect(await log()).not.toContain("supervisor --detach");
  });

  it("計画を起こせなければ、入った時刻のまま印を戻して失敗で終わる（次のハートビートで打ち直す）", async () => {
    await writeFile(join(root, "work/.nd/standby"), "2026-12-21T01:00:00.000Z\n");
    await writeFile(join(root, "work/.nd/standby-plan"), "");
    await writeFile(join(root, "detach-fails"), "");
    const ran = await run("wake");
    expect(ran.code).toBe(14);
    expect((await readFile(join(root, "work/.nd/standby"), "utf8")).trim()).toBe("2026-12-21T01:00:00.000Z");
  });

  it("答えだけで起きて、オーガナイザーがまだ何も受けていなければ、計画を起こした後に、引継ぎ文書から続けるよう端末へ送る", async () => {
    await run("standby");
    expect(await typed()).toEqual([]);
    await run("wake");
    const lines = await typed();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(DOC);
    expect(lines[1]).toBe("-L ndf-lanes send-keys -t session Enter");
  });

  it("人の文を受けたオーガナイザーには、何も送らない", async () => {
    await run("standby");
    await transcript(HELD);
    await run("wake");
    expect(await typed()).toEqual([]);
  });

  it("待機モードでなければ何もしない", async () => {
    const ran = await run("wake");
    expect(ran.code).toBe(0);
    expect(await log()).toEqual([]);
  });
});

describe("待機モードのままの停止と再開（#1568）", () => {
  it("人の入力を待つ会話には、止める前の引継ぎを頼まない（文書は入るときに直してある）", async () => {
    await run("standby");
    await rm(join(root, "ndf.log"));
    await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":[],"state":"idle"},"items":[]}');
    const ran = await run("stop", "acme/web", "1");
    expect(ran.code).toBe(0);
    expect((await log()).some((l) => l.startsWith("relay handoff"))).toBe(false);
    expect(ran.out).not.toContain("handoff_");
  });

  // 手順が使うイメージの中の置き場（/opt/nd-session）を、何もしない偽物に替えて打つ
  const start = async (...more: string[]) => {
    const image = join(root, "image");
    await mkdir(image, { recursive: true });
    await writeFile(join(image, "nd-relay-container-setup.sh"), "");
    await writeFile(join(image, "nd-runtime.mjs"), "");
    const copy = join(root, "session.sh");
    await writeFile(copy, (await readFile(SCRIPT, "utf8")).replaceAll("/opt/nd-session", image));
    // 起動した会話が書くセッションファイル（消してから待つので、中継の起動の偽物が書く）
    await mkdir(join(root, "relay", SES, "sessions"), { recursive: true });
    // 中継が動いているときは、その会話のセッションファイルがもうある
    await writeFile(join(root, "relay", SES, "sessions/1.json"), '{"role":"organizer"}');
    await writeFile(join(root, "home/.claude.json"), "{}");
    await symlink("/bin/true", join(root, "bin", "claude"));
    return await runScript(copy, "start", SES, "acme/web", ...more);
  };
  // 案内の文が何行もあるので、会話の指定がある最後の行を見る
  const spawned = async () => (await log()).find((l) => /--(?:session-id|resume) /.test(l)) ?? "";

  it("再開した空の会話に、引継ぎ文書から続けるよう頼む", async () => {
    await run("standby");
    await writeFile(join(root, "relay.json"), JSON.stringify({ items: [{ name: "session", running: false, session_id: HELD, cwd: join(root, "work/web") }] }));
    const ran = await start();
    expect(ran.out).toBe("");
    expect(await spawned()).toMatch(new RegExp(`--session-id ${HELD} nd-factory .*${DOC}`));
    expect(await exists("standby")).toBe(false);
  });

  it("ミッションのセッションも、始めた後に待機モードに入り、戻すとバトラーと計画を起こす。テーマの相談は入らない（#2422）", async () => {
    await start("thm_1");
    expect(standbyAt((await run("standby")).out)).toBeNull();
    await rm(join(root, "bin", "claude"));
    expect((await start("thm_1", "", `mission/${SES}`)).out).toBe("");
    await rm(join(root, "ndf.log"));
    expect(standbyAt((await run("standby")).out)).not.toBeNull();
    expect(await log()).toContain("supervisor --stop");
    await rm(join(root, "ndf.log"));
    expect((await run("wake")).code).toBe(0);
    const calls = await log();
    expect(calls.findIndex((l) => l.startsWith("relay spawn --name butler"))).toBeGreaterThanOrEqual(0);
    expect(calls).toContain("supervisor --detach");
  });

  it("別の PC から移って初めて起こすと、作り直しの印を消して依存を裏で入れ、移ってきた案内を渡す。次の再開では渡さない（#2349）", async () => {
    const given = async () => (await readFile(join(root, "talk.log"), "utf8")).includes("別の PC から移ったばかり");
    await writeFile(join(root, "relay.json"), '{"items":[]}');
    await writeFile(join(root, "work/.nd/carried.json"), JSON.stringify({ restart: false, runs: [], interrupted: [] }));
    for (const mark of ["carry-arriving", "carry-deps"]) await writeFile(join(root, "work/.nd", mark), "");
    expect((await start()).out).toBe("");
    expect([await given(), await exists("carry-arriving"), await exists("carried.json")]).toEqual([true, false, true]);
    // 依存は裏で入れるので、印が消えるのを待つ
    await vi.waitFor(async () => expect(await exists("carry-deps")).toBe(false), 10_000);
    await rm(join(root, "talk.log"));
    await rm(join(root, "bin", "claude"));
    await start();
    expect([await given(), await exists("carried.json")]).toEqual([false, false]);
  });

  it("人の文を受けていた会話は、同じ会話を続けるだけで、何も頼まない", async () => {
    await run("standby");
    await transcript(HELD);
    await writeFile(join(root, "relay.json"), JSON.stringify({ items: [{ name: "session", running: false, session_id: HELD, cwd: join(root, "work/web") }] }));
    await start();
    expect(await spawned()).toMatch(new RegExp(`--resume ${HELD}$`));
  });
});
