import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { WRAPPER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { parentProcess, sameProcess, sessionProcess, type SessionProcess } from "./processes.ts";
import { readJsonFile } from "./questions.ts";
import { writeFileAtomic } from "./state.ts";

// 中継（ndf relay）が、同じセッションの中で新しい会話へ切り替えたことを見分ける部分（local-conversation.md の「続きの会話」）。
// 中継は、自分の子として Claude Code を 1 つずつ起動する。hook は、中継のプロセスごとに、つながる会話の並びを `relays/` に書く

/** 中継が子の Claude Code に渡す、その子の会話の ID */
const RELAY_SESSION_ENV = "NDF_RELAY_SESSION";
const RELAYS_DIR = "relays";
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
  const path = join(relayDir, RELAYS_DIR, `${relay.pid}.json`);
  const read = await readJsonFile(path, chainFile);
  // プロセスの番号は使い回される
  const known = read !== null && sameProcess(read.relay, relay) ? read.sessions : null;
  const launched = env[RELAY_SESSION_ENV] === session.id;
  // 会話の中のシェルから始めた Claude Code にも、中継の環境変数は渡る
  if (!launched && known === null) return null;
  const sessions = nextChain(known ?? [], session, launched);
  await mkdir(join(relayDir, RELAYS_DIR), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, JSON.stringify({ relay, sessions }), 0o600);
  return sessions.slice(0, -1);
}

function nextChain(known: readonly string[], { id, source }: { id: string; source: string | undefined }, launched: boolean): readonly string[] {
  // 同じ会話の起動し直し（アカウントの切り替えなど）
  if (known.at(-1) === id) return known;
  return launched && source === "startup" ? [...known.filter((one) => one !== id), id].slice(-CHAIN_MAX) : [id];
}
