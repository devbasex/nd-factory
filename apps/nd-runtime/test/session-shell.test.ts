import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { type IssueFacts, newIssueFacts } from "../src/session-queues.ts";
import { maskOf } from "../src/session-secrets.ts";
import { ndfInSession, SESSION_ENV } from "../src/session-shell.ts";
import { readQueueIn } from "./fixtures/session-jobs.ts";

// nd ランタイムがコンテナの外から打つ `ndf` の環境（#2440）。本物の sh と、session.sh が置く本物の読み込みのスクリプトで動かし、ndf と redmine-cli だけを偽物にする

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const NOW = Date.parse("2026-12-14T10:00:00Z");
const KEY = `acme-key-"it's"-1`;
const LATER = "acme-key-later-2";

let root: string;
/** redmine-cli が受ける API キー */
const acceptKey = (key: string): void => writeFileSync(join(root, "accepted"), key);
const executable = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
};
/** 資格情報を環境変数からだけ読む、偽の redmine-cli。失敗の文に、わざと API キーを書く */
const installRedmine = (path: string): void =>
  executable(path, `#!/bin/sh\n[ "$REDMINE_SERVER" = https://redmine.example.com ] && [ "$REDMINE_API_KEY" = "$(cat "${root}/accepted")" ] || { echo "bad key $REDMINE_API_KEY" >&2; exit 1; }\necho ok\n`);
const inContainer = (): Record<string, string> => ({ PATH: `${join(root, "system")}:${env["PATH"] ?? ""}`, HOME: join(root, "home"), ND_RELAY_CONTAINER_NAME: "web", ND_WORK: join(root, "work"), ND_SECRETS: join(root, "secrets"), ND_SECRETS_LOADER: join(root, "nd", "secrets-env.sh"), ND_BASHRC: join(root, "bash.bashrc") });
const session = (step: string, input = ""): void => {
  const done = spawnSync("bash", [SCRIPT, step], { env: inContainer(), input, encoding: "utf8" });
  expect([done.status, done.stderr]).toEqual([0, ""]);
};
const give = (key: string): void => session("secrets", JSON.stringify([{ name: "REDMINE_SERVER", kind: "env", value: "https://redmine.example.com" }, { name: "REDMINE_API_KEY", kind: "env", value: key }]));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nd-session-shell-")));
  for (const dir of ["nd", "secrets", "home", "work/web/.ndf"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "work/web/.ndf/project.json"), JSON.stringify({ issues: { primary: "redmine", redmine: { url: "https://redmine.example.com" } } }));
  // `ndf tickets show` は redmine を PATH から探して子として起こし、無ければ no_copy、失敗なら auth で止まる（ai-plugins の tickets/read.py と adapters/redmine.py）
  executable(
    join(root, "system", "ndf"),
    `#!/usr/bin/env bash
case "$*" in
*"tickets show"*)
  stop() { printf '{"status":"stopped","summary":"%s","metrics":{"error":"%s"}}\\n' "$REDMINE_SERVER" "$1"; exit 2; }
  command -v redmine > /dev/null || stop no_copy
  redmine api > /dev/null || stop auth
  echo '{"status":"ok","metrics":{"subject":"見積の丸めを直す","is_closed":false}}' ;;
*"run --status"*) echo '{"items":[{"kind":"issue","name":"#1","result":"done","step":"close","reason":null,"pr":null,"usd":0,"updated_at":"2026-12-14T09:30:00+00:00"},{"kind":"issue","name":"#2","result":"done","step":"close","reason":null,"pr":null,"usd":0,"updated_at":"2026-12-14T09:20:00+00:00"}]}' ;;
*) echo '{"items":[],"metrics":{"status_version":1,"state":"running","repos":[]}}' ;;
esac
`,
  );
  acceptKey(KEY);
  session("secrets-entry");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

type Asked = { calls: string[]; reasons: string[] };
/** `docker exec <コンテナ>` の後ろを、本物の sh で打つ。edit はスクリプトを書き換える（直す前の形を作るのに使う） */
const dockerOf = (calls: string[], edit: (script: string) => string = (script) => script): CommandRunner => async (args) => {
  calls.push(...args);
  const [command = "", ...rest] = args.slice(2).map((arg) => edit(arg).replaceAll('"/work/', `"${root}/work/`));
  const { status, stdout, stderr } = spawnSync(command, rest, { env: inContainer(), encoding: "utf8" });
  return { code: status ?? 1, stdout, stderr };
};
/** 題と、読めなかった理由。Issue 1・2 の順 */
const titles = async (facts: IssueFacts = newIssueFacts(), at = NOW, asked: Asked = { calls: [], reasons: [] }, edit?: (script: string) => string) => {
  const queue = await readQueueIn(dockerOf(asked.calls, edit), "nd-ses_a", at, facts, maskOf([KEY, LATER]), (reason) => asked.reasons.push(reason));
  const text = JSON.stringify([queue, asked]);
  for (const value of [KEY, LATER]) for (const shown of [value, JSON.stringify(value).slice(1, -1)]) expect(text).not.toContain(shown);
  return queue?.runs.map((run) => run.title ?? run.title_missing);
};
const READ = ["見積の丸めを直す", "見積の丸めを直す"];

describe("docker exec の sh から打つ ndf", () => {
  it("接続先と API キーをシークレットだけで渡したセッションで、題を読める。読み込みを外した形では認証できない。値は引数・ログの理由・送る値に出ない", async () => {
    installRedmine(join(root, "system", "redmine"));
    give(KEY);
    const asked: Asked = { calls: [], reasons: [] };
    expect(await titles(newIssueFacts(), NOW, asked)).toEqual(READ);
    expect(asked.reasons).toEqual([]);
    const before: Asked = { calls: [], reasons: [] };
    expect(await titles(newIssueFacts(), NOW, before, (script) => script.replace(SESSION_ENV, ""))).toEqual(["auth", "auth"]);
    expect(before.reasons).toEqual(["issue:auth"]);
  });

  it("後から足した・替えたシークレットは、次に読む回から効き、5 分を待たずに読み直す", async () => {
    installRedmine(join(root, "system", "redmine"));
    const facts = newIssueFacts();
    expect(await titles(facts)).toEqual(["auth", "auth"]);
    give(KEY);
    facts.secretsAt = NOW + 1_000;
    expect(await titles(facts, NOW + 60_000)).toEqual(READ);
    acceptKey(LATER);
    expect(await titles()).toEqual(["auth", "auth"]);
    give(LATER);
    expect(await titles()).toEqual(READ);
  });

  it.each([
    ["~/.local/bin", "home/.local/bin", null],
    ["~/bin", "home/bin", null],
    ["~/.bashrc で PATH に足した場所", "work/tools", 'echo noise; export PATH="$HOME/../work/tools:$PATH"\n'],
    ["途中で終わる ~/.bashrc があっても、~/bin", "home/bin", "exit 3\n"],
  ])("会話の中で入れた redmine-cli が見つかる（%s）", async (_name, dir, bashrc) => {
    give(KEY);
    expect(await titles()).toEqual(["no_cli", "no_cli"]);
    installRedmine(join(root, dir, "redmine"));
    if (bashrc !== null) writeFileSync(join(root, "home", ".bashrc"), bashrc);
    expect(await titles()).toEqual(READ);
  });

  it("利用者の場所にある同じ名前のコマンドで、もとの ndf を替えない。引数は区切りを保って渡す", async () => {
    executable(join(root, "home/bin/ndf"), "#!/bin/sh\necho other\n");
    executable(join(root, "system/ndf"), '#!/bin/sh\nprintf "%s|" "$@"\n');
    const { stdout } = await dockerOf([])(["exec", "nd-ses_a", ...ndfInSession(["ask", "answer", "--note=a b", "$(id)"])]);
    expect(stdout).toBe("ask|answer|--note=a b|$(id)|");
  });

  it("session.sh が打つ ndf にも、シークレットと利用者のコマンドの場所を渡す", () => {
    installRedmine(join(root, "home/bin/redmine"));
    give(KEY);
    executable(join(root, "system/ndf"), `#!/bin/sh\n[ "$1" = --version ] || redmine api >> "${root}/seen" 2>&1\n`);
    const git = (...args: string[]): void => expect(spawnSync("git", ["-C", join(root, "work/web"), "-c", "user.name=a", "-c", "user.email=ops@example.com", ...args]).status).toBe(0);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "first");
    git("worktree", "add", "-q", "-b", "run/7", ".worktrees/run/7");
    mkdirSync(join(root, "work/.nd"));
    session("carry-deps");
    expect(readFileSync(join(root, "seen"), "utf8")).toBe("ok\n");
  });
});
