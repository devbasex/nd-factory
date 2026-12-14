import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// 偽の共有ディレクトリ（machines.md の「会話が届くまで」のセッションファイルの形）と、偽のホームの会話ログを一時のディレクトリに作る。
// 置き換えは、ラッパーと同じく一時ファイルからの名前の変更で行う

export type SessionFileInput = {
  id: string;
  role?: "organizer" | "conductor";
  transcriptPath: string;
  configDir?: string;
  relay?: boolean;
  containerId?: string;
  name?: string;
  startedAt?: string;
  ndfVersion?: string;
  process?: { pid: number; started: string };
};

export type FakeHome = {
  /** ホームのディレクトリ */
  home: string;
  /** 共有ディレクトリ（`sessions/` を含む。状態ディレクトリの `relay/`） */
  relay: string;
  /** `<home>/.claude` */
  claude: string;
  /** `<home>/.claude/projects` */
  projects: string;
};

/** 偽のホームと共有ディレクトリを作る。`<home>/.claude/projects/-work-app` ができる */
export async function makeHome(root: string, stateDir: string): Promise<FakeHome> {
  const home = join(root, "home");
  const claude = join(home, ".claude");
  const projects = join(claude, "projects");
  const relay = join(stateDir, "relay");
  await mkdir(join(projects, "-work-app"), { recursive: true });
  await mkdir(join(relay, "sessions"), { recursive: true });
  return { home, relay, claude, projects };
}

/** アカウントのディレクトリを作る。`projectsLink` が真なら、`projects` は `~/.claude/projects` へのリンク。偽なら実のディレクトリ */
export async function makeAccount(fake: FakeHome, name: string, projectsLink: boolean): Promise<string> {
  const dir = join(fake.claude, "ndf", "accounts", name);
  await mkdir(dir, { recursive: true });
  if (projectsLink) await symlink(fake.projects, join(dir, "projects"));
  else await mkdir(join(dir, "projects", "-work-app"), { recursive: true });
  return dir;
}

export async function writeSessionFile(relay: string, input: SessionFileInput): Promise<string> {
  const path = join(relay, "sessions", `${input.id}.json`);
  const body = {
    session_id: input.id,
    name: input.name ?? `名前-${input.id}`,
    role: input.role ?? "organizer",
    started_at: input.startedAt ?? "2026-12-10T01:00:00Z",
    ndf_version: input.ndfVersion ?? "11.4.1",
    ...(input.containerId === undefined ? {} : { container_id: input.containerId }),
    transcript_path: input.transcriptPath,
    ...(input.configDir === undefined ? {} : { config_dir: input.configDir }),
    ...(input.relay === undefined ? {} : { relay: input.relay }),
    ...(input.process === undefined ? {} : { process: input.process }),
  };
  await replaceFile(path, JSON.stringify(body));
  return path;
}

export async function writeStatusFile(relay: string, id: string, value: unknown): Promise<string> {
  const path = join(relay, "sessions", `${id}.status.json`);
  await replaceFile(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}

/** 一時ファイルからの名前の変更で書く */
export async function replaceFile(path: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, path);
}

/** statusline の見本の値（`LocalSessionStatus` の形） */
export function sampleStatus(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    updated_at: "2026-12-10T01:02:03Z",
    model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
    effort: "high",
    context: { used_percentage: 12.5, window_size: 200000 },
    cost_usd: 1.25,
    workspace: { repository: "nd-factory", branch: "main" },
    ...over,
  };
}

/** JSONL の行を作る（会話の中身は読まれないので、形は任意） */
export function jsonlLine(n: number, pad = 0): string {
  return JSON.stringify({ type: "user", n, text: "あ".repeat(pad) }) + "\n";
}

/** 本体の会話ログの隣の `<会話の ID>/subagents/` に、サブエージェントの会話ログと、呼び出しの ID を持つ `.meta.json` を書く。会話ログのパスを返す */
export async function addSubagent(bodyPath: string, agentId: string, content: string, toolUseId?: string): Promise<string> {
  const dir = join(bodyPath.slice(0, -".jsonl".length), "subagents");
  await mkdir(dir, { recursive: true });
  if (toolUseId !== undefined) await writeFile(join(dir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: "general-purpose", toolUseId }));
  const path = join(dir, `agent-${agentId}.jsonl`);
  await writeFile(path, content);
  return path;
}
