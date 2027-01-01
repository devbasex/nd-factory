import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "node:process";
import { Readable } from "node:stream";
import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import machinesDummy from "@nd-factory/contracts/generated/dummy/machines.list.json" with { type: "json" };
import secretsDummy from "@nd-factory/contracts/generated/dummy/secrets.list.json" with { type: "json" };
import sessionsDummy from "@nd-factory/contracts/generated/dummy/session_containers.list.json" with { type: "json" };
import queuesDummy from "@nd-factory/contracts/generated/dummy/session_queues.list.json" with { type: "json" };
import type { GuideMode } from "@nd-factory/contracts/values";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import { developmentCommand } from "../src/development-command.ts";
import { blobSha } from "../src/development-records.ts";
import { createGuideModeHolder } from "../src/guide-mode.ts";
import { pcSettingsPath } from "../src/ndf-settings.ts";
import { onboardingCommand } from "../src/onboarding-command.ts";
import { gitConfigEnv } from "./support.ts";

// 開発への移行のテストの周り。ndf-home は本物の git と手元の bare のリポジトリで、GitHub と nd-factory の API は、状態を持つ偽物にする

const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
export const HOME = "acme-user/ndf-home";
export const NAME = "acme-user/sample";
export const THEME = id("thm", "a001");
export const [HOME_PROJECT, PROJECT, TEAM, OTHER_TEAM, MACHINE, OTHER_MACHINE] = [id("prj", "a001"), id("prj", "a002"), id("team", "a001"), id("team", "a002"), id("mch", "b001"), id("mch", "b002")];
/** ndf-home の git の履歴にだけある文 */
export const HOME_HISTORY = "元のリポジトリの履歴";
export const MISSION_NUMBER = 41;
export const MISSION_TITLE = "秋の企画の相談";
const ENV = { PATH: env["PATH"], HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...gitConfigEnv({ "user.name": "acme", "user.email": "ops@example.com", "init.defaultBranch": "main" }) };

export type Pull = { number: number; state: "open" | "closed"; merged: boolean; branch: string; from: string; files: string[]; sha: string; mergeable_state: string; tree?: Map<string, string> };
export type Repo = { id: number; name: string; visibility: string; can_push: boolean; default_branch: string; created_at: string; files: Map<string, string> | null; isProtected: boolean; pulls: Pull[]; issues: { title: string; text: string }[] };
export const repo = (over: Partial<Omit<Repo, "files">> & { paths?: string[] | null } = {}): Repo => {
  const { paths = ["README.md"], ...rest } = over;
  return { id: 7, name: NAME, visibility: "private", can_push: true, default_branch: "main", created_at: "2026-01-01T00:00:00Z", files: paths === null ? null : new Map(paths.map((path) => [path, "0".repeat(40)])), isProtected: false, pulls: [], issues: [], ...rest };
};

/** GitHub の代わり。create・onWrite が、作成と書き込みの 1 回ごとの起き方を決める（文を返すと断り、投げると応答が無い） */
export function createGithub(repos: Repo[] = [], create: (make: () => void) => Promise<string | void> | string | void = (make) => make()) {
  /** 外へ書いた要求の全部 */
  const writes: { args: string[]; input: string }[] = [];
  const objects = new Map<string, Map<string, string>>();
  const blobs = new Map<string, Buffer>();
  const state = { onIssue: (make: () => string): string => make(), onMerge: (): string | null => null };
  const newSha = (tree: Map<string, string>): string => {
    const sha = (objects.size + 1).toString(16).padStart(40, "c");
    objects.set(sha, tree);
    return sha;
  };
  const ok = (value: unknown) => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
  const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });

  const write = (found: Repo, method: string, path: string, input: string) => {
    const { tree: entries = [], ...body } = JSON.parse(input || "{}") as Partial<Record<"content" | "base_tree" | "sha" | "head", string>> & { tree?: { path: string; sha: string }[] | string };
    if (path === "git/blobs") {
      const bytes = Buffer.from(body.content ?? "", "base64");
      blobs.set(blobSha(bytes), bytes);
      return ok(blobSha(bytes));
    }
    if (path === "git/trees") return ok(newSha(new Map([...(objects.get(body.base_tree ?? "") ?? []), ...(typeof entries === "string" ? [] : entries).map(({ path: at, sha }) => [at, sha] as const)])));
    if (path === "git/commits") return ok(newSha(objects.get(String(entries))!));
    if (path === "git/refs") return ok(newSha(objects.get(body.sha ?? "")!));
    if (path === "git/refs/heads/main" && method === "PATCH") {
      if (found.isProtected) return fail("gh: Repository rule violations found\n\nChanges must be made through a pull request.\n\n (HTTP 422)");
      found.files = objects.get(body.sha ?? "")!;
      return ok(body.sha);
    }
    if (path === "pulls") {
      const tree = [...objects.values()].at(-1)!;
      const number = 100 + found.pulls.length;
      found.pulls.push({ number, state: "open", merged: false, branch: body.head ?? "", from: found.name, files: [...tree.keys()].filter((file) => !found.files!.has(file)), sha: "d".repeat(40), mergeable_state: "clean", tree });
      return ok(number);
    }
    const merging = found.pulls.find(({ number }) => path === `pulls/${number}/merge`);
    if (merging !== undefined) {
      const refused = state.onMerge() ?? (body.sha === merging.sha ? null : "gh: Head branch was modified. Review and try the merge again. (HTTP 409)");
      if (refused !== null) return fail(refused);
      merge(found, merging);
      return ok(true);
    }
    throw new Error(`知らない書き込み ${method} ${path}`);
  };

  const read = (found: Repo, path: string) => {
    if (path === "") return ok({ id: found.id, name: found.name, visibility: found.visibility, can_push: found.can_push, default_branch: found.default_branch, created_at: found.created_at });
    if (path.startsWith("git/trees/")) return found.files === null ? fail("gh: Git Repository is empty. (HTTP 409)") : ok({ truncated: false, files: [...found.files].map(([at, sha]) => ({ path: at, sha })) });
    if (path === "commits/HEAD") {
      const sha = newSha(found.files!);
      return ok({ commit: sha, tree: sha });
    }
    if (path.startsWith("issues?")) return null;
    const pull = found.pulls.find(({ number }) => path === `pulls/${number}` || path.startsWith(`pulls/${number}/files`));
    if (pull === undefined) return fail("gh: Not Found (HTTP 404)");
    if (path.includes("/files")) return { code: 0, stdout: pull.files.map((file) => `${JSON.stringify([file, file])}\n`).join(""), stderr: "" };
    return ok({ state: pull.state, merged: pull.merged, sha: pull.sha, branch: pull.branch, from: pull.from, changed_files: pull.files.length, mergeable_state: pull.mergeable_state });
  };

  const gh: CommandRunner = async (args, opts) => {
    const flag = (name: string): string => args[args.indexOf(name) + 1] ?? "";
    if (args[0] === "repo") {
      writes.push({ args: [...args], input: "" });
      const refused = await create(() => repos.push(repo({ id: repos.length + 1, name: args[2] ?? "", visibility: args.includes("--private") ? "private" : "public", created_at: new Date().toISOString() })));
      return typeof refused === "string" ? fail(refused) : ok("");
    }
    if (args[1] === "user") return { code: 0, stdout: "acme-user\n", stderr: "" };
    if (args[1]?.startsWith("user/memberships") === true) return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "pr") {
      const prefix = /startswith\("(.*?)"\)/.exec(flag("--jq"))?.[1] ?? "?";
      const numbers = repos.find(({ name }) => name === flag("--repo"))!.pulls.filter(({ branch, from }) => branch.startsWith(prefix) && from === flag("--repo")).map(({ number }) => number);
      return ok(numbers.length === 0 ? null : Math.max(...numbers));
    }
    if (args[0] === "issue") {
      const { issues, name } = repos.find((one) => one.name === flag("--repo"))!;
      writes.push({ args: [...args], input: opts?.input ?? "" });
      const reply = state.onIssue(() => `https://github.com/${name}/issues/${issues.push({ title: flag("--title"), text: opts?.input ?? "" })}`);
      return reply.startsWith("https://") ? { code: 0, stdout: `${reply}\n`, stderr: "" } : fail(reply);
    }
    const path = args.find((arg) => arg.startsWith("repos")) ?? "";
    const found = repos.find((one) => path === `repositories/${one.id}` || path === `repos/${one.name}` || path.startsWith(`repos/${one.name}/`));
    if (found === undefined) return fail("gh: Not Found (HTTP 404)");
    const rest = path.startsWith("repositories/") ? "" : path.slice(`repos/${found.name}/`.length);
    if (path.includes("/issues?")) {
      const marks = [...flag("--jq").matchAll(/contains\("(.*?)"\)/g)].map(([, mark = "印が無い"]) => mark);
      return { code: 0, stdout: found.issues.flatMap(({ text }, i) => (marks.some((mark) => text.includes(mark)) ? [`https://github.com/${found.name}/issues/${i + 1}\n`] : [])).join(""), stderr: "" };
    }
    if (!args.includes("-X")) return read(found, rest)!;
    writes.push({ args: [...args], input: opts?.input ?? "" });
    if (rest === "contents/README.md") {
      found.files = new Map([["README.md", "0".repeat(40)]]);
      return ok("");
    }
    return write(found, flag("-X"), rest, opts?.input ?? "");
  };
  return { gh, writes, repos, blobs, state };
}

/** 人か AI がマージした */
export function merge(found: Repo, pull: Pull): void {
  Object.assign(pull, { state: "closed", merged: true });
  found.files = new Map([...found.files!, ...(pull.tree ?? new Map(pull.files.map((file) => [file, "1".repeat(40)])))]);
}

type Row = Record<string, unknown>;
type Preparation = { state: string; number: number | null; problem?: string; text?: string };

/** nd-factory の API の代わり。同じ冪等キーには前の結果を返す */
export function createApi() {
  const at = "2026-01-02T00:00:00.000Z";
  const world = {
    projects: [{ project_id: HOME_PROJECT, team_id: TEAM, name: "ndf-home", shared_document_repository: null as string | null, repositories: [HOME] }],
    machines: [{ machine_id: MACHINE, enabled_team_ids: null as string[] | null }, { machine_id: OTHER_MACHINE, enabled_team_ids: null as string[] | null }],
    sessions: [{ project_id: HOME_PROJECT, machine_id: MACHINE, session_id: id("ses", "c0ff"), short_id: MISSION_NUMBER as number | null, name: MISSION_TITLE, state: "running", repository: HOME }],
    confirmations: [] as { digest: string; destination: Row | null; valid: boolean; confirmation_id: string; created_at?: string }[],
    preparation: { state: "pending", number: null } as Preparation | null,
    secrets: [] as Row[],
    startReply: (): "ok" | "lost" | string => "ok",
    /** 始めたセッションの計画の、項目と実行の結果の語。null は、まだ届いていない */
    queue: null as { items: string[]; runs: string[]; unread?: true } | null,
  };
  const created: Row[] = [];
  const teamUpdates: Row[] = [];
  const settled = new Map<string, Row>();
  const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });

  const start = (item: Row): Row => {
    const key = String(item["idempotency_key"]);
    const before = settled.get(key);
    if (before !== undefined) return before;
    const how = world.startReply();
    const isRefused = how !== "ok" && how !== "lost";
    const session_id = id("ses", `d00${created.length + 1}`);
    const result = isRefused ? { ok: false, status: 409, reason: how } : { ok: true, item: { session_id, state: "preparing" } };
    settled.set(key, result);
    if (!isRefused) {
      created.push(item);
      world.sessions.push({ project_id: String(item["project_id"]), machine_id: String(item["machine_id"]), session_id, short_id: null, name: String(item["name"]), state: "preparing", repository: String(item["repository"]) });
    }
    if (how === "lost") throw new TypeError("fetch failed");
    return result;
  };

  const answers: Readonly<Record<string, (item: Row) => unknown>> = {
    "projects/list": () => list(world.projects.map(({ repositories: _, ...row }) => row)),
    "projects/get": ({ project_id }) => {
      const found = world.projects.find((row) => row.project_id === project_id);
      if (found === undefined) return { ok: false, status: 404, reason: "not_found" };
      const { repositories: _, ...row } = found;
      return { ok: true, item: { ...row, version: 1, transfer: null, running_sessions: 0, cloud_federation: null } };
    },
    "repositories/list": ({ project_id }) => list(world.projects.find((row) => row.project_id === project_id)!.repositories.map((github_repo, i) => ({ repo_id: id("repo", `a10${i}`), project_id, github_repo, primary: i === 0, added_at: at, doc_branch: null, doc_paths: ["docs"] }))),
    "teams/list": () => list([{ team_id: TEAM, name: "acme", my_role: "owner" }, { team_id: OTHER_TEAM, name: "beta", my_role: "owner" }]),
    "development_confirmations/list": ({ digest }) => list(world.confirmations.filter((row) => row.digest === digest).map((row) => ({ created_at: at, ...row, expires_at: at }))),
    "machines/list": () => list(world.machines.map((row) => ({ ...machinesDummy.normal[0]!.items[0], ...row }))),
    "machine_teams/update": (item) => {
      teamUpdates.push(item);
      const machine = world.machines.find((row) => row.machine_id === item["machine_id"])!;
      machine.enabled_team_ids = [...(machine.enabled_team_ids ?? []), String(item["team_id"])];
      return { ok: true, item: { machine_id: machine.machine_id, enabled_team_ids: machine.enabled_team_ids } };
    },
    "session_containers/list": () => list(world.sessions.map((row) => ({ ...sessionsDummy.normal[0]!.items[0], ...row }))),
    "session_queues/list": (target) => {
      if (world.queue === null) return list([]);
      const { queue, ...row } = queuesDummy.normal[0]!.items[0]!;
      const { items, runs, ...unread } = world.queue;
      return list([{ ...row, ...target, queue: { ...queue, ...unread, items: items.map((result) => ({ ...queue.items[0], result })), runs: runs.map((result) => ({ ...queue.runs[0], result })) } }]);
    },
    "session_containers/create": start,
    "session_containers/resume": ({ session_id }) => {
      Object.assign(world.sessions.find((row) => row.session_id === session_id)!, { state: "resuming" });
      return { ok: true, item: { session_id, state: "resuming" } };
    },
    "themes/list": () =>
      list([{ project_id: HOME_PROJECT, repository: HOME, private: true, commit: "a".repeat(40), themes: [{ theme_id: THEME, name: "家計を見直す", status: "active", path: "kakei/theme.md", latest_decision: null, next: null, updated_at: at, problem: null }], themes_omitted: 0, folders: [], folders_omitted: 0, truncated: false }]),
    "secrets/list": ({ holder }) => list(world.secrets.filter((row) => row["holder"] === holder).map(({ holder: _, ...row }) => ({ ...secretsDummy.normal[0]!.items[0], ...row }))),
    "ndf_setting_changes/get": ({ machine_id }) => ({
      ok: true,
      item: {
        machine_id,
        repository_writable: true,
        user_values: [],
        user_problems: [],
        changes: [],
        // 用意は、受け取った PC の行にだけ出る
        pulls: world.preparation === null || machine_id !== OTHER_MACHINE ? [] : [{ change_id: id("nsc", "e001"), repository: NAME, changes: [], prepare: true, conflicts: [], problem: null, text: "", created_at: at, updated_at: at, ...world.preparation }],
      },
    }),
  };
  const doFetch = (async (input: string, init: RequestInit) => {
    const route = new URL(input).pathname.replace("/v1/", "");
    const answer = answers[route];
    if (answer === undefined) throw new Error(`知らない API ${route}`);
    return new Response(JSON.stringify((JSON.parse(String(init.body)) as Row[]).map(answer)), { status: 200 });
  }) as unknown as typeof fetch;
  return { doFetch, world, created, teamUpdates };
}

/** ndf-home の origin と、ミッションのセッションの作業場所 */
export async function createHome() {
  const root = await mkdtemp(join(tmpdir(), "nd-development-test-"));
  const git = async (dir: string, ...args: string[]): Promise<string> => {
    const { code, stdout, stderr } = await createCommandRunner("git", ENV)(args, { cwd: join(root, dir) });
    if (code !== 0) throw new Error(stderr);
    return stdout;
  };
  await mkdir(join(root, "secrets", "mission"), { recursive: true });
  await writeFile(join(root, "secrets", "mission", "api"), "https://api.example.com");
  await writeFile(join(root, "secrets", "mission", "header"), "Authorization: Bearer example-proof\n");
  await git(".", "init", "-q", "--bare", "origin.git");
  await git(".", "clone", "-q", "origin.git", "home");
  await writeFile(join(root, "home", "README.md"), "# home\n");
  await git("home", "add", "-A");
  await git("home", "commit", "-q", "-m", HOME_HISTORY);
  await git("home", "push", "-q", "origin", "HEAD:main");
  await git("home", "checkout", "-q", "-b", "mission/one");

  type Outside = { gh?: CommandRunner; doFetch?: typeof fetch; hasSecrets?: boolean };
  /** コマンドを 1 回実行する。待つ時間は、時計を進めるだけで本当には待たない。onSleep は、待つたびに呼ぶ */
  const running = async (run: (io: Parameters<typeof onboardingCommand>[1], deps: NonNullable<Parameters<typeof onboardingCommand>[2]>) => Promise<number>, input: string, { gh = async () => { throw new Error("gh は使わない"); }, doFetch = createApi().doFetch, hasSecrets = false }: Outside = {}, onSleep: () => void = () => undefined) => {
    const out: string[] = [];
    const err: string[] = [];
    let nowMs = Date.now();
    const clock = { now: () => new Date(nowMs), iso: () => new Date(nowMs).toISOString(), epochMs: () => nowMs };
    const sleep = async (ms: number) => {
      nowMs += ms;
      onSleep();
      return await Promise.resolve();
    };
    const io = { out: (line: string) => void out.push(line), err: (line: string) => void err.push(line), stdin: Readable.from([input]), env: { ...ENV, ND_SECRETS: join(root, "secrets") }, home: join(root, "user") };
    const before = nowMs;
    const code = await run(io, { gh, doFetch, clock, sleep, home: async () => await Promise.resolve({ repository: HOME, dir: join(root, "home"), hasSecrets, session: MISSION_NUMBER }) });
    const lines = out.map((line) => JSON.parse(line) as Row);
    return { code, err: err.join("\n"), lines, last: lines.at(-1) ?? null, waitedMs: nowMs - before };
  };
  type Given = [outside?: Outside, onSleep?: () => void];
  const cmd = async (args: readonly string[], ...given: Given) => await running(async (io, deps) => await developmentCommand(args, io, deps), "", ...given);
  /** オンボーディングのコマンド。input は標準入力 */
  const onboard = async (args: readonly string[], input = "", ...given: Given) => await running(async (io, deps) => await onboardingCommand(args, io, deps), input, ...given);
  const pushed = new Map<string, Uint8Array>();
  return {
    root,
    git,
    /** 会話の AI が push した、記録のフォルダのファイルの今の中身 */
    pushed,
    cmd,
    onboard,
    start: async (...more: string[]) => String((await cmd(["start", "sample", ...more])).last?.["folder"]),
    /** GitHub（bare の main）にある記録 */
    recorded: async (folder: string) => JSON.parse(await git("origin.git", "show", `main:developments/${folder}/record.json`)) as DevelopmentRecord,
    /** GitHub（bare の main）にあるファイルの文 */
    textOf: async (path: string) => await git("origin.git", "show", `main:${path}`),
    /** 会話の AI が、記録のフォルダのファイルを替えて main へ push する。null は消す */
    put: async (folder: string, files: Readonly<Record<string, string | Uint8Array | null>>) => {
      await git("home", "fetch", "-q", "origin", "main");
      await git("home", "checkout", "-q", "--detach", "FETCH_HEAD");
      for (const [path, content] of Object.entries(files)) {
        const at = join(root, "home", "developments", folder, path);
        await mkdir(dirname(at), { recursive: true });
        await (content === null ? rm(at) : writeFile(at, content));
        if (content === null) pushed.delete(path);
        else pushed.set(path, typeof content === "string" ? new TextEncoder().encode(content) : content);
      }
      await git("home", "add", "-A");
      await git("home", "commit", "-q", "-m", "渡す文書");
      await git("home", "push", "-q", "origin", "HEAD:main");
    },
    /** 進め方を替える。コンテナの NDF のユーザーの設定に、nd ランタイムが渡す形で置く */
    guide: async (mode: GuideMode) => {
      const path = pcSettingsPath(ENV, join(root, "user"), "user");
      const holder = createGuideModeHolder();
      holder.accept(mode);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, holder.settingsFor({}).user ?? "{}");
    },
    secrets: async (values: readonly string[]) => await writeFile(join(root, "secrets", "secrets.json"), JSON.stringify(values.map((value, i) => ({ name: `ACME_${i}`, kind: "env", value })))),
    remove: async () => await rm(root, { recursive: true, force: true }),
  };
}
