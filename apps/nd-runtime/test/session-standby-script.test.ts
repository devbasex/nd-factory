import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// 待機モードの手順（session.sh の standby・wake・butler・start の一部。docs/nd-factory/detail/session-restarts.md の「待機モード」）を、偽物の ndf で打つ。
// ndf は、実行の一覧（runs.json）とスーパーバイザーの様子（supervisor.json）を答え、ほかの呼び出しを ndf.log に残す

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
type Ran = { code: number; out: string };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-standby-"));
  for (const dir of ["bin", "home", "work/.nd", "work/web"]) await mkdir(join(root, dir), { recursive: true });
  const ndf = `#!/bin/sh
echo "$*" >> "${root}/ndf.log"
case "$*" in
  "supervisor --status") cat "${root}/supervisor.json" ;;
  "run --status") cat "${root}/runs.json" ;;
  "relay ls") cat "${root}/relay.json" ;;
  "relay handoff --progress") echo '{"items":[]}' ;;
  "relay handoff --all --wait "*) cat "${root}/handoff.json" ;;
  "relay context resolve") echo '{"metrics":{"limit":100000}}' ;;
  "supervisor --detach") [ ! -e "${root}/detach-fails" ] || { echo "計画を起こせない" >&2; exit 1; } ;;
esac
`;
  await writeFile(join(root, "bin", "ndf"), ndf, { mode: 0o755 });
  await writeFile(join(root, "runs.json"), '{"items":[]}');
  await writeFile(join(root, "relay.json"), `{"items":[{"name":"session","running":true,"cwd":"${root}/work/web"}]}`);
  await writeFile(join(root, "handoff.json"), '{"status":"ok","items":[{"name":"session","done":true},{"name":"butler","done":true}]}');
  await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":[{"repo":"web"}],"state":"running"},"items":[]}');
  // 相談でないセッション（テーマが空）
  await writeFile(join(root, "work/.nd/consultation"), "  \n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = async (...args: string[]): Promise<Ran> =>
  await new Promise((resolve) =>
    execFile("bash", [SCRIPT, ...args], { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: join(root, "home"), ND_WORK: join(root, "work"), ND_SECRETS: join(root, "secrets"), ND_PROJECT: join(root, "project.json") } }, (error, stdout, stderr) =>
      resolve({ code: error === null ? 0 : Number(error.code), out: `${stdout}${stderr}` }),
    ),
  );
const log = async (): Promise<string[]> => (await readFile(join(root, "ndf.log"), "utf8").catch(() => "")).split("\n").filter((l) => l !== "");
const exists = async (name: string): Promise<boolean> => await readFile(join(root, "work/.nd", name)).then(() => true, () => false);
const standbyAt = (out: string): string | null => out.split("\n").find((l) => l.startsWith("standby_at: "))?.slice("standby_at: ".length) ?? null;

describe("待機モードに入る（#1568）", () => {
  it("すべての会話に引継ぎ文書を直させてから、バトラーと計画を止め、入った時刻の印を置く。オーガナイザーの会話は止めない", async () => {
    const ran = await run("standby");
    expect(ran.code).toBe(0);
    const at = standbyAt(ran.out);
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
    expect((await readFile(join(root, "work/.nd/standby"), "utf8")).trim()).toBe(at);
    const calls = await log();
    const handoff = calls.indexOf("relay handoff --all --wait 120");
    expect(handoff).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("relay stop butler")).toBeGreaterThan(handoff);
    expect(calls.indexOf("supervisor --stop")).toBeGreaterThan(handoff);
    expect(calls).not.toContain("relay stop session");
    // 起こすときに計画を起こし直す印。人は中断していなかった
    expect(await exists("standby-plan")).toBe(true);
    expect(await exists("standby-paused")).toBe(false);
  });

  it("引継ぎ文書を直さなかった会話があっても入り、その名前を出す", async () => {
    await writeFile(join(root, "handoff.json"), '{"status":"stopped","items":[{"name":"session","done":false},{"name":"butler","done":true}]}');
    const ran = await run("standby");
    expect(ran.code).toBe(0);
    expect(standbyAt(ran.out)).not.toBeNull();
    expect(ran.out).toContain('"handoff_missed":["session"]');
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

  it("人が計画を中断していたら、その印を残す", async () => {
    await writeFile(join(root, "supervisor.json"), '{"metrics":{"repos":[{"repo":"web"}],"state":"paused"},"items":[]}');
    await run("standby");
    expect(await exists("standby-paused")).toBe(true);
  });

  it("もう入っていれば何も止めず、入った時刻だけを出す。相談では入らない", async () => {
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

  it("印が無ければ、消えたバトラーを立て直す", async () => {
    const ran = await run("butler");
    expect(ran.code).toBe(0);
    expect((await log()).some((l) => l.startsWith("relay spawn --name butler"))).toBe(true);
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

  it("待機モードでなければ何もしない", async () => {
    const ran = await run("wake");
    expect(ran.code).toBe(0);
    expect(await log()).toEqual([]);
  });
});
