import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { stopLeft } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitConfigEnv } from "./support.ts";

// 止める前の支度（session.sh の stop。docs/nd-factory/detail/session-restarts.md の「止める前の支度と強制」）を、本物の git で打つ。
// GitHub の代わりに手元の bare のリポジトリを使い、ndf は、実行の一覧（runs.json）とスーパーバイザーの様子（supervisor.json）を答え、--stop を受けても止まらない偽物にする。--pause は pauses.json があるときだけスーパーバイザーを中断にする

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
type Ran = { code: number; out: string };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-stop-"));
  for (const dir of ["bin", "home", "work/.nd"]) await mkdir(join(root, dir), { recursive: true });
  const ndf = `#!/bin/sh
case "$*" in
  "supervisor --status") cat "${root}/supervisor.json" ;;
  "run --status") cat "${root}/runs.json" ;;
  "supervisor --pause --within "*) echo "$*" >> "${root}/ndf.log"; [ ! -e "${root}/pauses.json" ] || cp "${root}/pauses.json" "${root}/supervisor.json" ;;
  "relay ls") echo '{"items":[{"name":"session","session_id":"conv-1"}]}' ;;
  "relay handoff --progress") [ ! -e "${root}/no-handoff" ] || exit 2; echo '{"items":[]}' ;;
  "relay handoff --all --wait "*) echo "$*" >> "${root}/ndf.log"; [ ! -e "${root}/handoff-hangs" ] || exec sleep 600; cat "${root}/handoff.json" ;;
  *) echo "$*" >> "${root}/ndf.log" ;;
esac
`;
  await writeFile(join(root, "bin", "ndf"), ndf, { mode: 0o755 });
  await writeFile(join(root, "runs.json"), '{"items":[]}');
  await writeFile(join(root, "handoff.json"), '{"status":"ok","items":[{"name":"session","role":null,"done":true}]}');
  await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":[],"state":"idle"},"items":[]}');
  await sh("git init -q --bare -b main origin.git && git clone -q origin.git seed 2> /dev/null && cd seed && git commit -q --allow-empty -m first && git push -q origin main && git branch -q behind && git push -q origin behind");
  await sh("git clone -q origin.git work/web 2> /dev/null");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const IDENT = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
const run = async (file: string, args: readonly string[]): Promise<Ran> =>
  await new Promise((resolve) =>
    execFile(file, args, { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: join(root, "home"), ND_WORK: join(root, "work"), GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), ...IDENT } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), out: `${stdout}${stderr}` })),
  );
async function sh(command: string): Promise<string> {
  const { code, out } = await run("bash", ["--norc", "-euc", command]);
  if (code !== 0) throw new Error(out);
  return out.trim();
}
const stop = async (...more: string[]) => await run("bash", [SCRIPT, "stop", "acme/web", "1", ...more]);
/** 出力の「left: <JSON>」の行。無ければ null */
const leftOf = (out: string) => {
  const line = out.split("\n").find((l) => l.startsWith("left: "));
  return line === undefined ? null : stopLeft.parse(JSON.parse(line.slice("left: ".length)));
};
const commit = async (branch: string) => await sh(`cd work/web && git checkout -q -B ${branch} && git commit -q --allow-empty -m ${branch} && git rev-parse HEAD`);
const tip = async (branch: string) => await sh(`git -C origin.git rev-parse ${branch}`);

describe("止める前の push（#1494）", () => {
  it("コミット済みで push していない自分のブランチを、同じ名前のブランチへ push する", async () => {
    const head = await commit("feature/login");
    const ran = await stop();
    expect(ran.code).toBe(0);
    expect(await tip("feature/login")).toBe(head);
    expect(leftOf(ran.out)).toEqual({ unpushed: [], runs: [] });
    // 会話の ID を残してから止める
    expect((await readFile(join(root, "work/.nd/conversation"), "utf8")).trim()).toBe("conv-1");
  });

  it("保護されたブランチ（main・develop）へは push せず、push できなかったものとして出す", async () => {
    const before = await tip("main");
    await commit("main");
    await commit("develop");
    const ran = await stop();
    expect(await tip("main")).toBe(before);
    expect(await sh("git -C origin.git branch --list develop")).toBe("");
    expect(leftOf(ran.out)?.unpushed).toEqual(expect.arrayContaining([{ repository: "web", branch: "main", reason: "protected" }, { repository: "web", branch: "develop", reason: "protected" }]));
  });

  it("GitHub の側が先へ進んでいたブランチは、強制で push せず、断られたものとして出す", async () => {
    await sh("cd seed && git checkout -q behind && git commit -q --allow-empty -m upstream && git push -q origin behind");
    const upstream = await tip("behind");
    await sh("cd work/web && git checkout -q -b behind origin/behind");
    await commit("behind");
    const ran = await stop();
    expect(await tip("behind")).toBe(upstream);
    expect(leftOf(ran.out)?.unpushed).toEqual([{ repository: "web", branch: "behind", reason: "rejected" }]);
  });

  it("上限までに区切れなかった実行の番号を出す", async () => {
    await writeFile(join(root, "runs.json"), JSON.stringify({ items: [{ name: "#12", result: "running", updated_at: "2026-01-02T23:00:00Z" }] }));
    const ran = await stop();
    expect(leftOf(ran.out)?.runs).toEqual([12]);
  });

  it("上限までに中断しなかったスーパーバイザー（ndf supervisor）を出す。中断したら出さない", async () => {
    // 待つ間の sleep は待たない偽物にし、上限まで待つ流れを速く通す
    await writeFile(join(root, "bin", "sleep"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":["web"],"state":"running"},"items":[]}');
    const running = await stop();
    expect(await readFile(join(root, "ndf.log"), "utf8")).toContain("supervisor --pause --within 1");
    expect(leftOf(running.out)).toEqual({ unpushed: [], runs: [], queue: true });

    await writeFile(join(root, "pauses.json"), '{"metrics":{"repos":["web"],"state":"paused"},"items":[]}');
    expect(leftOf((await stop()).out)).toEqual({ unpushed: [], runs: [] });
  });

  it("強制では push もせず、支度の残りも出さない。会話の ID は残す", async () => {
    const before = await sh("git -C origin.git for-each-ref");
    await commit("feature/login");
    const ran = await stop("force");
    expect(ran.code).toBe(0);
    expect(await sh("git -C origin.git for-each-ref")).toBe(before);
    expect(leftOf(ran.out)).toBeNull();
    expect((await readFile(join(root, "work/.nd/conversation"), "utf8")).trim()).toBe("conv-1");
  });
});

describe("止める前の引継ぎ文書（#1494）", () => {
  it("動いているすべての対話の会話に、会話ごとの上限を付けて引継ぎ文書を直させてから push する。済めば残りに出さない", async () => {
    const head = await commit("feature/login");
    const ran = await stop();
    expect(ran.code).toBe(0);
    const log = await readFile(join(root, "ndf.log"), "utf8");
    expect(log).toContain("relay handoff --all --wait 120");
    // 引継ぎ文書を直させた後に push し、会話を止める
    expect(log.indexOf("relay handoff")).toBeLessThan(log.indexOf("relay stop"));
    expect(await tip("feature/login")).toBe(head);
    expect(leftOf(ran.out)).toEqual({ unpushed: [], runs: [] });
  });

  it("上限までに応答しなかった会話は、済まなかったものとして名前を出し、次の支度へ進む", async () => {
    await writeFile(join(root, "handoff.json"), JSON.stringify({ status: "stopped", items: [{ name: "organizer", done: false, reason: "上限 120 秒までに応答の区切りが来ず、頼めなかった" }, { name: "butler", done: true }] }));
    const head = await commit("feature/login");
    const ran = await stop();
    expect(ran.code).toBe(0);
    expect(leftOf(ran.out)).toEqual({ unpushed: [], runs: [], handoff_missed: ["organizer"] });
    expect(await tip("feature/login")).toBe(head);
    expect(await readFile(join(root, "ndf.log"), "utf8")).toContain("relay stop");
  });

  it("引継ぎの口そのものが返らなくても、上限で打ち切り、できなかったことを出して止める", async () => {
    // 上限の秒を 1 秒に縮める timeout の偽物で、応答しない口を速く通す
    const real = (await sh("command -v timeout")).trim();
    await writeFile(join(root, "bin", "timeout"), `#!/bin/sh\nshift\nexec ${real} 1 "$@"\n`, { mode: 0o755 });
    await writeFile(join(root, "handoff-hangs"), "");
    const ran = await stop();
    expect(ran.code).toBe(0);
    expect(leftOf(ran.out)).toEqual({ unpushed: [], runs: [], handoff_skipped: "failed" });
    expect(await readFile(join(root, "ndf.log"), "utf8")).toContain("relay stop");
  });

  it("口を持たない前の版の NDF では、引継ぎを飛ばしたことを出して、ほかの支度を続ける", async () => {
    await writeFile(join(root, "no-handoff"), "");
    const head = await commit("feature/login");
    const ran = await stop();
    expect(ran.code).toBe(0);
    expect(leftOf(ran.out)).toEqual({ unpushed: [], runs: [], handoff_skipped: "unsupported" });
    expect(await tip("feature/login")).toBe(head);
    expect(await readFile(join(root, "ndf.log"), "utf8")).not.toContain("relay handoff --all");
  });

  it("強制では引継ぎ文書を頼まない", async () => {
    await stop("force");
    expect(await readFile(join(root, "ndf.log"), "utf8").catch(() => "")).not.toContain("relay handoff");
  });
});

describe("支度の進みと打ち切り（#1494）", () => {
  const stepsOf = (out: string) => out.split("\n").flatMap((l) => (l.startsWith("step: ") ? [l.slice("step: ".length)] : []));

  it("支度の段階（区切る・引継ぎ・push・止める）を順に出す。強制では出さない", async () => {
    expect(stepsOf((await stop()).out)).toEqual(["settle", "handoff", "push", "stop"]);
    expect(stepsOf((await stop("force")).out)).toEqual([]);
  });

  it("打ち切りの印があれば、push も Claude Code の停止もせずに 75 で終わる。次の stop は印を消してから始める", async () => {
    // スーパーバイザーの中断を待つ間に、取りやめか強制への切り替えで印が置かれる
    await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":["web"],"state":"running"},"items":[]}');
    await writeFile(join(root, "bin", "sleep"), `#!/bin/sh\ntouch "${root}/work/.nd/stop-interrupt"\n`, { mode: 0o755 });
    const before = await sh("git -C origin.git for-each-ref");
    await commit("feature/login");
    const ran = await stop();
    expect(ran.code).toBe(75);
    expect(stepsOf(ran.out)).toEqual(["settle"]);
    expect(await sh("git -C origin.git for-each-ref")).toBe(before);
    expect(await readFile(join(root, "ndf.log"), "utf8")).not.toContain("relay stop");
    // 区切ったキューは、続けて打つ start が続ける印を残す
    expect(await sh("test -e work/.nd/queue-paused && echo kept")).toBe("kept");

    await writeFile(join(root, "bin", "sleep"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":[],"state":"idle"},"items":[]}');
    const again = await stop();
    expect(again.code).toBe(0);
    expect(await readFile(join(root, "ndf.log"), "utf8")).toContain("relay stop");
  });

  it("interrupt は打ち切りの印を置く", async () => {
    expect((await run("bash", [SCRIPT, "interrupt"])).code).toBe(0);
    expect(await sh("test -e work/.nd/stop-interrupt && echo placed")).toBe("placed");
  });
});
