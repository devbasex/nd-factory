import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptPlaces } from "./fixtures/container-files.ts";
import { gitConfigEnv } from "./support.ts";

// 別の PC から移ってきた作業場所のための手順（session.sh の fresh-work・carry-deps と会話への案内。docs/nd-factory/session-move.md の「移した先での戻し方」）

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));

let root: string;
let work: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-moved-"));
  work = join(root, "work");
  for (const dir of ["bin", "home", "work/.nd"]) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, "bin", "ndf"), `#!/bin/sh\necho "$*" >> "${root}/ndf.log"\nexit 1\n`, { mode: 0o755 });
  await writeFile(join(root, "claude-real"), "#!/bin/bash\nprintf '%s\\0' \"$@\"\n", { mode: 0o755 });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const bash = async (...args: string[]): Promise<string> => {
  const who = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
  return await new Promise((resolve, reject) =>
    execFile("bash", args, { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: join(root, "home"), ...scriptPlaces(root), ND_WORK: work, ND_SECRETS: join(root, "none"), ND_CLAUDE_REAL: join(root, "claude-real"), GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), ...who } }, (error, stdout) => (error === null ? resolve(stdout) : reject(error))),
  );
};
const put = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
};
const filesIn = async (folder: string): Promise<string[]> => (await readdir(folder, { recursive: true, withFileTypes: true })).flatMap((one) => (one.isFile() ? [join(one.parentPath, one.name).slice(folder.length + 1)] : [])).sort();

describe("作業場所を作り直す（fresh-work）", () => {
  it("前の作業場所を中へよけて残し、イメージの始めの中身にする。戻している途中で終わった中身は、よけずに消す", async () => {
    await put(join(work, ".nd/home/settings.json"), "始めの中身");
    const at = join(root, "volume");
    await put(join(at, "web/.env"), "前の作業");
    await put(join(at, ".nd/conversation"), "前の会話");

    await bash(SCRIPT, "fresh-work", at);
    const [time] = await readdir(join(at, ".nd/earlier"));
    const kept = [`.nd/earlier/${time}/.nd/conversation`, `.nd/earlier/${time}/web/.env`];
    expect(await filesIn(at)).toEqual([".nd/carry-arriving", ...kept, ".nd/home/settings.json"].sort());

    await put(join(at, "web/half.txt"), "途中");
    await put(join(at, ".nd/runs-to-continue"), "途中");
    await bash(SCRIPT, "fresh-work", at);
    expect(await filesIn(at)).toEqual([".nd/carry-arriving", ...kept, ".nd/home/settings.json"].sort());
  });

  it("空の作業場所には、よける置き場を作らない", async () => {
    const at = join(root, "volume");
    await mkdir(at);
    await bash(SCRIPT, "fresh-work", at);
    expect(await readdir(join(at, ".nd"))).toEqual(["carry-arriving"]);
  });
});

describe("依存を入れる（carry-deps）", () => {
  it("メインディレクトリのほかの worktree ごとに NDF の手順を打ち、失敗しても終えて、途中の印を消す", async () => {
    await bash("--norc", "-euc", "git init -q -b main work/web && cd work/web && git commit -q --allow-empty -m first && git worktree add -q -b run/7 .worktrees/run/7 && git worktree add -q -b run/8 .worktrees/run/8");
    await put(join(work, ".nd/carry-deps"), "");
    await bash(SCRIPT, "carry-deps");
    const asked = (await readFile(join(root, "ndf.log"), "utf8")).trim().split("\n").filter((line) => line !== "--version");
    expect(asked).toEqual([7, 8].map((n) => expect.stringMatching(new RegExp(`^worktree deps .*/web/\\.worktrees/run/${n} --if-unprepared$`))));
    expect(await readdir(join(work, ".nd"))).toEqual(["carry-deps.log"]);
  });
});

describe("会話への案内", () => {
  /** 入口から `claude` を起こしたときに渡る案内 */
  const guide = async (): Promise<string> => {
    const head = /^guide='(.*)$/m.exec(await readFile(SCRIPT, "utf8"))?.[1] ?? "";
    return (await bash(SCRIPT, "claude", "claude", "--append-system-prompt", head)).split("\0")[1] ?? "";
  };

  it("移っていなければ、何も足さない", async () => {
    expect(await guide()).not.toContain("別の PC");
  });

  it("依存か前の会話ログを入れている間はそのことを、戻せなかった記録と途中の操作はその名前を伝える", async () => {
    await put(join(work, ".nd/carry-rest"), "");
    await put(join(work, ".nd/carried.json"), JSON.stringify({ restart: true, runs: ["#7", "#8"], interrupted: ["web/.worktrees/run/7"] }));
    const text = await guide();
    expect(text).toMatch(/依存パッケージと前の会話ログは入れている途中/);
    expect(text).toMatch(/始め直しが要る（#7・#8）/);
    expect(text).toMatch(/引き継いでいない.*web\/\.worktrees\/run\/7/);

    await rm(join(work, ".nd/carry-rest"));
    expect(await guide()).not.toContain("入れている途中");
  });
});
