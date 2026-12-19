import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { WRAPPER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { parentProcess, sameProcess, sessionProcess, startedWithEnv, type SessionProcess } from "./processes.ts";
import { exists, readJsonFile } from "./questions.ts";
import { writeFileAtomic } from "./state.ts";

// 中継（ndf relay）が、同じセッションの中で新しい会話へ切り替えたことを見分ける部分（local-conversation.md の「続きの会話」）。
// 中継は、自分の子として Claude Code を 1 つずつ起動する。hook は、中継のプロセスごとに、つながる会話の並びを `relays/` に書く

/** 中継が子の Claude Code に渡す、その子の会話の ID */
const RELAY_SESSION_ENV = "NDF_RELAY_SESSION";
/** 中継が子の Claude Code に渡す、その中継の保存先。最後の名前が中継の名前（NDF の `registry.wrapper_dir`） */
const RELAY_DIR_ENV = "NDF_RELAY_DIR";
/** セッションを始める手順（session.sh の `wrapper`）が、人が話す会話の中継に付ける名前 */
const SESSION_RELAY_NAME = "session";
const RELAYS_DIR = "relays";
/** 止まった中継を利用者が打ち直すときに付ける環境変数（NDF の `relay/again.py`）。この値なら、中継は同じ会話を開いて自分の文を送る */
const RELAY_AGAIN_ENV = "NDF_RELAY_AGAIN";
const REOPENS = /^(?:first|resume:)/;
/** 並びに持つ会話の数の上限。超えたら古い方から落とす */
export const CHAIN_MAX = 50;

const chainFile = z.object({ relay: sessionProcess, sessions: z.array(z.string().regex(WRAPPER_ID_PATTERN)).min(1).max(CHAIN_MAX) });

/**
 * 始まった会話の、前の会話の ID の並び（古い順）。続きでなければ空、中継の子の会話でなければ null。
 * 続きにするのは、同じ中継が新しい会話（source が startup）を起動したときだけ。`/clear` と `/resume` は、利用者が会話を選び直したものなので続きにしない
 */
export async function continueChain(relayDir: string, session: { id: string; source: string | undefined }, claude: SessionProcess, env: NodeJS.ProcessEnv): Promise<readonly string[] | null> {
  if ((env[RELAY_SESSION_ENV] ?? "") === "") return null;
  const relay = await parentProcess(claude.pid);
  if (relay === null) return null;
  const known = await knownChain(relayDir, relay);
  const launched = env[RELAY_SESSION_ENV] === session.id;
  // 会話の中のシェルから始めた Claude Code にも、中継の環境変数は渡る
  if (!launched && known === null) return null;
  const sessions = nextChain(known ?? [], session, launched);
  await mkdir(join(relayDir, RELAYS_DIR), { recursive: true, mode: 0o700 });
  await writeFileAtomic(chainPath(relayDir, relay), JSON.stringify({ relay, sessions }), 0o600);
  return sessions.slice(0, -1);
}

/**
 * 会話が、セッションの中継（`ndf relay spawn --name session`）の起動したものか。中継が起動した会話か、同じ中継の会話で `/clear`・`/resume` して始めた会話なら真。
 * 会話の中のシェルから始めた Claude Code（`claude -p` も対話の形も）と、ほかの名前の中継の会話は偽。`continueChain` が並びを書く前にも後にも呼べる
 */
export async function sessionRelayed(relayDir: string, id: string, claude: SessionProcess | null, env: NodeJS.ProcessEnv): Promise<boolean> {
  const launchedBy = env[RELAY_SESSION_ENV] ?? "";
  if (launchedBy === "") return false;
  // 保存先を渡さない版の中継は、名前で分けない
  const dir = env[RELAY_DIR_ENV] ?? "";
  if (dir !== "" && basename(dir) !== SESSION_RELAY_NAME) return false;
  if (launchedBy === id) return true;
  // 会話の中のシェルから始めた Claude Code にも、中継の環境変数は渡る。親が、前に会話を起動した中継のときだけ当てる
  const relay = claude === null ? null : await parentProcess(claude.pid);
  return relay !== null && (await knownChain(relayDir, relay)) !== null;
}

const chainPath = (relayDir: string, relay: SessionProcess): string => join(relayDir, RELAYS_DIR, `${relay.pid}.json`);

/** この中継が起動した会話の並び。まだ無ければ null */
async function knownChain(relayDir: string, relay: SessionProcess): Promise<readonly string[] | null> {
  const read = await readJsonFile(chainPath(relayDir, relay), chainFile);
  // プロセスの番号は使い回される
  return read !== null && sameProcess(read.relay, relay) ? read.sessions : null;
}

/**
 * 始まった会話へ次に届く文が、人でなく中継の書いた文か。`continueChain` が並びを書く前に呼ぶ。
 * NDF は、文を送る起動の前にマーカーを置き、文が届くと消す。中継の最初の起動では利用者が打った文にもマーカーが付くので、打ち直しのほかは当てない
 */
export async function isRelayPrompt(relayDir: string, id: string, claude: SessionProcess, env: NodeJS.ProcessEnv, home: string): Promise<boolean> {
  if (env[RELAY_SESSION_ENV] !== id || !(await exists(promptMarkerPath(id, env, home)))) return false;
  const relay = await parentProcess(claude.pid);
  if (relay === null) return false;
  return (await knownChain(relayDir, relay)) !== null || REOPENS.test((await startedWithEnv(relay.pid, RELAY_AGAIN_ENV)) ?? "");
}

/** NDF の `relay/markers.py` が置くマーカー。置き場の根は NDF の `identity.py` と同じ順に決める */
const promptMarkerPath = (id: string, env: NodeJS.ProcessEnv, home: string): string =>
  join(env["NDF_STATE_HOME"] || env["XDG_STATE_HOME"] || join(home, ".local", "state"), "ndf", "relay", "markers", `${id}.json`);

function nextChain(known: readonly string[], { id, source }: { id: string; source: string | undefined }, launched: boolean): readonly string[] {
  // 同じ会話の起動し直し（アカウントの切り替えなど）
  if (known.at(-1) === id) return known;
  return launched && source === "startup" ? [...known.filter((one) => one !== id), id].slice(-CHAIN_MAX) : [id];
}
