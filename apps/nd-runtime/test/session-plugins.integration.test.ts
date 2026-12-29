import { type ChildProcessByStdio, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import { fakeDocker, NAMES, SES } from "./fixtures/fake-docker.ts";
import { createPluginRepository } from "./fixtures/plugin-repository.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { instruction, TEAM } from "./fixtures/session-containers.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// 本人が入れたプラグインと Skill を、本物の Claude Code の会話で使えること（docs/nd-factory/plugins.md の「届け方」。#2969）。
// 偽のサーバーの応答 session_plugins から、本物の nd ランタイムの繰り返しで、本物のコンテナ（--cap-drop ALL・no-new-privileges）に置く。
// 偽物にするのは、GitHub（コンテナの中の Git のリポジトリ）と Claude の API だけである。
// 打つには Docker と、Linux の Claude Code の実行ファイル（ND_CLAUDE。無ければセッションのコンテナの置き場）が要る

const IMAGE = env["ND_SESSION_IMAGE"] ?? "public.ecr.aws/docker/library/node:bookworm";
const CLAUDE = env["ND_CLAUDE"] ?? "/usr/local/lib/claude/claude";
const CONTAINER = `nd-session-plugins-it-${randomBytes(4).toString("hex")}`;
const PLUGINS = "/opt/nd-session/plugins";
const HOME = "/home/node";
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const WAIT = { timeout: 60_000, interval: 300 };

const docker = (args: readonly string[], input = "") => spawnSync("docker", [...args], { encoding: "utf8", input, timeout: 120_000 });
function must(args: readonly string[], input?: string): string {
  const result = docker(args, input);
  if (result.status !== 0) throw new Error(`docker ${args.slice(0, 6).join(" ")} が失敗した: ${result.stderr}`);
  return result.stdout;
}
const asUser = (command: string) => docker(["exec", CONTAINER, "bash", "-c", command]);
const putFile = (path: string, text: string) => must(["exec", "--interactive", CONTAINER, "bash", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "bash", path], text);

/** 人が会話する Claude Code。端末の口のある、本物の対話の会話を、セッションの `claude` の入口から起こす */
class Talk {
  readonly #id = randomUUID();
  readonly #config: string;
  readonly #child: ChildProcessByStdio<Writable, Readable, null>;
  #screen = "";

  constructor(config: string) {
    this.#config = config;
    putFile(`${config}/settings.json`, JSON.stringify({ skipDangerousModePermissionPrompt: true }));
    putFile(`${config}/.claude.json`, JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", projects: { [`${HOME}/web`]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
    const command = `claude --dangerously-skip-permissions --session-id ${this.#id} --append-system-prompt "$(cat ${HOME}/guide)"`;
    this.#child = spawn("docker", ["exec", "--interactive", ...claudeEnv(config), "--env", "TERM=xterm-256color", "--workdir", `${HOME}/web`, CONTAINER, "script", "-qfc", command, "/dev/null"], { stdio: ["pipe", "pipe", "ignore"] });
    this.#child.stdout.on("data", (chunk: Buffer) => (this.#screen += chunk.toString("utf8")));
  }

  async ready(): Promise<this> {
    await vi.waitFor(() => expect(this.#screen).toContain("❯"), WAIT);
    return this;
  }

  #log(): string[] {
    return asUser(`cat ${this.#config}/projects/*/${this.#id}.jsonl`).stdout.split("\n").filter((line) => line !== "");
  }

  /** 道具を 1 つ呼ばせ、その結果を返す */
  async #call(tool: string, input: object): Promise<string> {
    const before = this.#log().length;
    this.#child.stdin.write(`call ${tool} ${JSON.stringify(input)} END`);
    // 貼り付けとみなされないよう、文と Enter を分けて打つ
    await new Promise((resolve) => setTimeout(resolve, 700));
    this.#child.stdin.write("\r");
    const added = await vi.waitFor(() => {
      const lines = this.#log().slice(before);
      expect(lines.some((line) => line.includes('"subtype":"turn_duration"'))).toBe(true);
      return lines;
    }, WAIT);
    return added.filter((line) => line.includes('"type":"user"')).join("\n");
  }

  /** 次からの発言で、道具の結果に `expected` が出るまで打つ。見張りがフォルダの変化に気付くまでの間だけ待つ */
  async answers(tool: string, input: object, expected: string): Promise<void> {
    let last = "";
    for (let tries = 0; tries < 5; tries += 1) {
      last = await this.#call(tool, input);
      if (last.includes(expected)) return;
    }
    expect(last).toContain(expected);
  }

  async close(): Promise<void> {
    const closed = new Promise((resolve) => this.#child.once("close", resolve));
    this.#child.stdin.write("/exit");
    await new Promise((resolve) => setTimeout(resolve, 700));
    this.#child.stdin.write("\r");
    this.#child.stdin.end();
    await closed;
  }
}
const claudeEnv = (config: string): string[] =>
  Object.entries({ CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_OAUTH_TOKEN: `fake-${config.split("/").at(-1) ?? ""}`, ANTHROPIC_BASE_URL: "http://127.0.0.1:8099", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_UPDATES: "1" }).flatMap(([name, value]) => ["--env", `${name}=${value}`]);

// marketplace.json の側だけに中身の一覧があるプラグイン。フォルダに plugin.json が無い
const MANIFESTS: Readonly<Record<string, string>> = { course: JSON.stringify({ name: "course", skills: ["./learn"] }) };
const CHOSEN = ["course", "demo", "notes"];

const uses = async (talk: Talk): Promise<void> => {
  await talk.answers("Skill", { skill: "notes:notes" }, "Skill の中身");
  await talk.answers("Skill", { skill: "demo:hello" }, "プラグインの中身");
  await talk.answers("Skill", { skill: "course:learn" }, "一覧の側の Skill の中身");
  await talk.answers("mcp__plugin_demo_adder__add", { a: 2, b: 40 }, '"text":"42"');
};
const lacks = async (talk: Talk): Promise<void> => {
  await talk.answers("Skill", { skill: "notes:notes" }, "Unknown skill");
  await talk.answers("Skill", { skill: "demo:hello" }, "Unknown skill");
  await talk.answers("Skill", { skill: "course:learn" }, "Unknown skill");
  await talk.answers("mcp__plugin_demo_adder__add", { a: 2, b: 40 }, "No such tool available");
};

describe("本人が入れたプラグインを、本物の Claude Code の会話で使う", { timeout: 600_000 }, () => {
  let h: Harness;
  let sha: string;
  // 同じ名前のまま、Skill の中身と MCP サーバーを替えたコミット
  let next: string;
  const work = mkdtempSync(join(tmpdir(), "nd-session-plugins-"));
  const talks: Talk[] = [];

  beforeAll(async () => {
    const commit = createPluginRepository(work, "acme/skills");
    const files = {
      "demo/.claude-plugin/plugin.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "demo/.mcp.json": JSON.stringify({ mcpServers: { adder: { command: "node", args: ["/srv/peers.ts", "mcp"] } } }),
      "demo/skills/hello/SKILL.md": "---\nname: hello\ndescription: あいさつ\n---\nプラグインの中身\n",
      "course/learn/SKILL.md": "---\nname: learn\ndescription: 学ぶ\n---\n一覧の側の Skill の中身\n",
      "notes/SKILL.md": "---\nname: notes\ndescription: 書き方\n---\nSkill の中身\n",
    };
    sha = commit(files);
    next = commit({
      ...files,
      "demo/.mcp.json": JSON.stringify({ mcpServers: { renewed: { command: "node", args: ["/srv/peers.ts", "mcp"] } } }),
      "demo/skills/hello/SKILL.md": "---\nname: hello\ndescription: あいさつ\n---\n替えた後のプラグイン\n",
      "demo/skills/bye/SKILL.md": "---\nname: bye\ndescription: 別れ\n---\n増えた Skill\n",
      "notes/SKILL.md": "---\nname: notes\ndescription: 書き方\n---\n替えた後の Skill\n",
    });
    must(["run", "--detach", "--name", CONTAINER, "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "node", "--entrypoint", "sleep", IMAGE, "infinity"]);
    must(["exec", "--user", "0", CONTAINER, "install", "-d", "-m", "755", "/opt/nd-session", "/usr/local/lib/claude", "/srv/git"]);
    must(["cp", at("../session/session.sh"), `${CONTAINER}:/opt/nd-session/session.sh`]);
    must(["cp", "--follow-link", CLAUDE, `${CONTAINER}:/usr/local/lib/claude/claude`]);
    must(["cp", at("fixtures/claude-peers.ts"), `${CONTAINER}:/srv/peers.ts`]);
    cpSync(join(work, "acme"), join(work, "copy"), { recursive: true });
    must(["cp", join(work, "copy"), `${CONTAINER}:/srv/git/acme`]);
    must(["exec", "--user", "0", CONTAINER, "bash", "-c", "ln -sfn /usr/local/lib/claude/claude /usr/local/bin/claude && bash /opt/nd-session/session.sh claude-entry"]);
    putFile(`${HOME}/.gitconfig`, '[url "file:///srv/git/"]\n  insteadOf = https://github.com/\n[safe]\n  directory = *\n');
    // 会話の案内の 1 行目。`claude` の入口は、これで人が会話する Claude Code を見分ける
    putFile(`${HOME}/guide`, /^guide='(.+)$/m.exec(readFileSync(at("../session/session.sh"), "utf8"))![1]!);
    putFile(`${HOME}/web/README.md`, "web");
    must(["exec", "--detach", CONTAINER, "node", "/srv/peers.ts", "api"]);

    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const real = createCommandRunner("docker");
    const fake = fakeDocker();
    fake.containers.set("nd-relay-collector", { running: true, labels: {}, args: [] });
    /** プラグインの手順だけを、本物のコンテナで打つ */
    const runner: CommandRunner = async (args, opts) =>
      args.some((arg) => arg.startsWith("plugin")) && args.includes("/opt/nd-session/session.sh") ? await real(args.map((arg) => (arg === NAMES.container ? CONTAINER : arg)), opts) : await fake.runner(args, opts);
    h.server.sessionInstructions = [instruction()];
    h.server.enabledTeams = [TEAM];
    h.server.featureFlags = [{ name: "plugins", on: true }];
    h.server.sessionPlugins = [];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await beat(() => asUser(`test -d ${PLUGINS}`).status === 0);
  });
  afterEach(async () => {
    for (const talk of talks.splice(0)) await talk.close();
  });
  afterAll(async () => {
    await h.cleanup();
    docker(["rm", "--force", CONTAINER]);
    rmSync(work, { recursive: true, force: true });
  });

  /** 条件が成り立つまで、ハートビートの時計を進める。コンテナの中の手順は本物の時間で動くので、間に少し待つ */
  const beat = async (condition: () => boolean): Promise<void> => {
    for (let tries = 0; tries < 60; tries += 1) {
      await h.runFor(60_000);
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("プラグインの配置が、待つ間に終わらなかった");
  };
  // フォルダの名前は <プラグインの名前>@<ハッシュ>
  const listed = () => asUser(`ls ${PLUGINS} | cut -d@ -f1`).stdout.split("\n").filter((name) => name !== "");
  const choose = async (names: readonly string[], commit_sha = sha): Promise<void> => {
    h.server.sessionPlugins = [{ session_id: SES, plugins: names.map((name) => ({ name, repository: "acme/skills", path: name, commit_sha, ...(MANIFESTS[name] === undefined ? {} : { manifest: MANIFESTS[name] }) })) }];
    const isPlaced = () => !names.includes("notes") || asUser(`cat ${PLUGINS}/notes@*/skills/notes/SKILL.md`).stdout.includes("替えた後") === (commit_sha === next);
    await beat(() => listed().join() === names.join() && isPlaced());
  };
  const open = async (config: string): Promise<Talk> => {
    const talk = new Talk(config);
    talks.push(talk);
    return await talk.ready();
  };

  it("会話の途中で足すと次の発言から使え、アカウントを切り替えても使え、消すと使えなくなる", async () => {
    const first = await open(`${HOME}/.claude`);
    await lacks(first);
    await choose(CHOSEN);
    await uses(first);

    // アカウントの側に自分の skills フォルダがある形でも届く
    const other = `${HOME}/.claude/ndf/accounts/other`;
    putFile(`${other}/skills/own/SKILL.md`, "---\nname: own\ndescription: 自分の\n---\n自分の\n");
    const second = await open(other);
    await uses(second);
    await choose([]);
    await lacks(second);
    await lacks(first);
    expect(h.server.heartbeats.flatMap(({ placed_plugins }) => placed_plugins ?? []).at(-1)).toEqual({ session_id: SES, plugins: [] });
  });

  it("使ったことのある会話の途中で新しいバージョンに替えると、始め直さずに次の発言から新しい中身を使い、元に戻せる", async () => {
    await choose(CHOSEN);
    const talk = await open(`${HOME}/.claude`);
    await uses(talk);
    await choose(CHOSEN, next);
    await talk.answers("Skill", { skill: "demo:hello" }, "替えた後のプラグイン");
    await talk.answers("Skill", { skill: "demo:bye" }, "増えた Skill");
    await talk.answers("Skill", { skill: "notes:notes" }, "替えた後の Skill");
    await talk.answers("mcp__plugin_demo_renewed__add", { a: 2, b: 40 }, '"text":"42"');
    await talk.answers("mcp__plugin_demo_adder__add", { a: 2, b: 40 }, "No such tool available");
    await choose(CHOSEN);
    await talk.answers("Skill", { skill: "demo:hello" }, "プラグインの中身");
    await talk.answers("Skill", { skill: "notes:notes" }, "Skill の中身");
    await talk.answers("mcp__plugin_demo_adder__add", { a: 2, b: 40 }, '"text":"42"');
    await talk.answers("Skill", { skill: "demo:bye" }, "Unknown skill");
  });

  it("置いたものは root のもので、中の利用者は読めるが、書き換え・追加・削除・置き換えのどれもできない", async () => {
    await choose(CHOSEN);
    const demo = must(["exec", CONTAINER, "bash", "-c", `ls -d ${PLUGINS}/demo@*`]).trim();
    const skill = `${demo}/skills/hello/SKILL.md`;
    expect(asUser(`find ${PLUGINS} ! -user root`).stdout).toBe("");
    expect(asUser(`cat ${skill}`).stdout).toContain("プラグインの中身");
    for (const command of [`echo x >> ${skill}`, `chmod u+w ${skill}`, `rm -f ${skill}`, `mkdir ${PLUGINS}/other`, `touch ${demo}/x`, `mv ${demo} ${PLUGINS}/moved`, `mv ${PLUGINS} ${PLUGINS}.old`]) expect(asUser(command).status, command).not.toBe(0);
    expect(asUser(`cat ${skill}`).stdout).toContain("プラグインの中身");
  });

  it("ndf run のワーカーの Claude Code には見えない", async () => {
    await choose(CHOSEN);
    const { stdout } = docker(["exec", ...claudeEnv(`${HOME}/.claude`), "--workdir", `${HOME}/web`, CONTAINER, "claude", "-p", "--append-system-prompt", "あなたは開発者です。", "--output-format", "stream-json", "--verbose", "依頼"]);
    const init = stdout.split("\n").find((line) => line.includes('"subtype":"init"')) ?? "";
    expect(init).toContain('"plugins"');
    expect(init).not.toMatch(/course|demo|notes/);
  });
});
