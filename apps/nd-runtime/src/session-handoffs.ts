import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type SessionHandoffDocument, type SessionInstruction, type SessionProject } from "@nd-factory/contracts/machine-endpoint";
import { handoffBody, handoffFacts, handoffName, SESSION_HANDOFF_BODY_MAX, SESSION_HANDOFF_PURPOSE_MAX, SESSION_HANDOFFS_MAX } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { RELAY_ROOT } from "./collect.ts";
import { writeFileAtomic } from "./state.ts";
import { sha256Hex } from "./tail.ts";

// 前のセッションから続ける（docs/nd-factory/detail/session-handoffs.md の「前のセッションから続ける」）の nd ランタイムの側。
// コンテナの中の hook が、clone の .ndf/handoff/ の直下の引継ぎ文書を共有ディレクトリへ写し（noteHandoffs）、ホストの nd ランタイムが
// それを収集コンテナで読んで、変わったものだけを API へ送る（readHandoffNote・createHandoffSender）。始める段階 handoff では、
// 選ばれた文書を API から受け取る（createHandoffReceiver）。本文はログにも記録にも出さない

/** 共有ディレクトリに hook が書く、写しのファイル */
export const HANDOFFS_FILE = "handoffs.json";
/** リポジトリを取得する場所（session.sh の clone_dir と同じ） */
const WORK = "/work";
/** clone の中の引継ぎ文書の置き場（NDF の決まり） */
const HANDOFF_DIR = ".ndf/handoff";
/** 収集コンテナで写しを読む上限（ミリ秒） */
const READ_TIMEOUT_MS = 10_000;
/** 受け取りを試す回数 */
const RECEIVE_TRIES = 3;

/** hook が書く写し。本文の SHA-256 は、読む側（ホスト）が計算し直す。too_large は、大きさか数の上限で送らなかった文書の数 */
const handoffNote = z.strictObject({
  handoffs: z.array(z.strictObject({ ...handoffFacts.shape, body: handoffBody })).max(SESSION_HANDOFFS_MAX),
  too_large: z.int().min(0),
});
type HandoffNote = z.infer<typeof handoffNote>;

/** 頭書き（`---` で挟んだ先頭の行）の `キー: 値`。無ければ空 */
function frontMatter(text: string): ReadonlyMap<string, string> {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") return new Map();
  const end = lines.indexOf("---", 1);
  if (end < 0) return new Map();
  const found = new Map<string, string>();
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (m === null) continue;
    found.set(String(m[1]), String(m[2]).trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  return found;
}

/** 頭書きの written_at を UTC の時刻にする。読めなければ null */
function writtenAt(value: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** 写す文書か。`<名前>-history.md` と、頭書きの status が active でないものは写さない（NDF の `ndf records handoff list` と同じ見分け） */
const isHandoffFile = (file: string): boolean => file.endsWith(".md") && !file.endsWith("-history.md") && handoffName.safeParse(file.slice(0, -3)).success;

/** リポジトリ 1 つの clone の、写す引継ぎ文書。置き場が無ければ空 */
async function repositoryHandoffs(repository: string, work: string): Promise<{ docs: HandoffNote["handoffs"]; tooLarge: number }> {
  const dir = join(work, repository.slice(repository.indexOf("/") + 1), HANDOFF_DIR);
  const files = await readdir(dir).catch(() => [] as string[]);
  const docs: HandoffNote["handoffs"] = [];
  let tooLarge = 0;
  for (const file of files.filter(isHandoffFile).sort()) {
    const path = join(dir, file);
    // リンクとディレクトリは追わない
    if ((await lstat(path).catch(() => null))?.isFile() !== true) continue;
    const body = await readFile(path, "utf8").catch(() => null);
    if (body === null) continue;
    if (Buffer.byteLength(body) > SESSION_HANDOFF_BODY_MAX) {
      tooLarge += 1;
      continue;
    }
    const head = frontMatter(body);
    const status = head.get("status");
    if (status !== undefined && status !== "active") continue;
    const purpose = head.get("purpose") ?? "";
    docs.push({ repository, name: file.slice(0, -3), purpose: purpose === "" ? null : purpose.slice(0, SESSION_HANDOFF_PURPOSE_MAX), written_at: writtenAt(head.get("written_at")), body });
  }
  return { docs, tooLarge };
}

/** 写しを組む。主リポジトリとサブリポジトリの順に、1 セッション SESSION_HANDOFFS_MAX 個まで。超えた分は too_large に数える */
export async function collectHandoffs(project: SessionProject, work: string = WORK): Promise<HandoffNote> {
  const all: HandoffNote["handoffs"] = [];
  let tooLarge = 0;
  for (const { github_repo } of project.repositories) {
    const found = await repositoryHandoffs(github_repo, work);
    all.push(...found.docs);
    tooLarge += found.tooLarge;
  }
  return { handoffs: all.slice(0, SESSION_HANDOFFS_MAX), too_large: tooLarge + Math.max(0, all.length - SESSION_HANDOFFS_MAX) };
}

/**
 * hook が、引継ぎ文書を共有ディレクトリ `relay` へ写す。設定の写しの無いコンテナ（受け取る前）では何もしない。相談のセッションは写さず、前に写したものも消す。
 * 前と同じ中身なら書かない
 */
export async function noteHandoffs(relay: string, project: SessionProject | null, work: string = WORK): Promise<void> {
  if (project === null) return;
  const path = join(relay, HANDOFFS_FILE);
  if (project.consultation) return await rm(path, { force: true });
  const text = JSON.stringify(await collectHandoffs(project, work));
  if ((await readFile(path, "utf8").catch(() => null)) === text) return;
  await writeFileAtomic(path, text, 0o600);
}

/** 収集コンテナで読んだ、セッション 1 つの写し。送る形にし、本文の SHA-256 を計算する */
export type ReadHandoffs = { readonly handoffs: readonly SessionHandoffDocument[]; readonly tooLarge: number };

/** 収集コンテナで、セッションの共有ディレクトリの写しを読む。まだ無い・読めない・形が違えば null（送らない。サーバーの写しは前のまま） */
export async function readHandoffNote(docker: CommandRunner, collectorName: string, sessionId: string, signal?: AbortSignal): Promise<ReadHandoffs | null> {
  const result = await docker(["exec", collectorName, "cat", `${RELAY_ROOT}/${sessionId}/${HANDOFFS_FILE}`], { timeoutMs: READ_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  if (result?.code !== 0) return null;
  try {
    const note = handoffNote.safeParse(JSON.parse(result.stdout));
    if (!note.success) return null;
    return { handoffs: note.data.handoffs.map((doc) => ({ ...doc, sha256: sha256Hex(doc.body) })), tooLarge: note.data.too_large };
  } catch {
    return null;
  }
}

type HandoffsRequest = { readonly session_id: string; readonly handoffs: readonly SessionHandoffDocument[] };

/** 送る写しの控え。セッションごとに、最後に読んだ全部と、最後に送り終えた全部を持つ（メモリ。起こし直した後に 1 回は送る。同じ中身はサーバーが書かない） */
export function createHandoffSender() {
  const latest = new Map<string, readonly SessionHandoffDocument[]>();
  const sent = new Map<string, string>();
  const keyOf = (handoffs: readonly SessionHandoffDocument[]): string => JSON.stringify(handoffs.map(({ repository, name, purpose, written_at, sha256 }) => [repository, name, purpose, written_at, sha256]));
  return {
    /** 読んだ写しを覚える。前に読んだものから変わったら真 */
    update: (sessionId: string, handoffs: readonly SessionHandoffDocument[]): boolean => {
      const before = latest.get(sessionId);
      latest.set(sessionId, handoffs);
      return before === undefined || keyOf(before) !== keyOf(handoffs);
    },
    /** 次に送る要求。送っていない変わりが無ければ null。1 回に 1 セッションずつ送る */
    next: (): HandoffsRequest | null => {
      for (const [session_id, handoffs] of latest) if (sent.get(session_id) !== keyOf(handoffs)) return { session_id, handoffs };
      return null;
    },
    /** 送り終えた（サーバーが受けたか、閉じたと返した） */
    sent: (request: HandoffsRequest): void => {
      sent.set(request.session_id, keyOf(request.handoffs));
    },
    /** 無くなったセッションの控えを捨てる */
    keep: (sessionIds: ReadonlySet<string>): void => {
      for (const id of [...latest.keys()]) if (!sessionIds.has(id)) latest.delete(id);
      for (const id of [...sent.keys()]) if (!sessionIds.has(id)) sent.delete(id);
    },
  };
}

type Session = Pick<SessionInstruction, "session_id" | "generation">;
/** 始める途中のセッションに渡された引継ぎ文書 */
export type HandedHandoff = { readonly repository: string; readonly name: string; readonly body: string };
type Waiting = { readonly session: Session; tries: number; readonly resolve: (handed: HandedHandoff | null) => void };

/** 選ばれた引継ぎ文書の受け取りの待ちの列。サーバーへの要求は 1 つの列に並べて送るので、送る側（run.ts）が順に引き取る */
export function createHandoffReceiver(onDue: () => void) {
  const waiting: Waiting[] = [];
  return {
    due: (): boolean => waiting.length > 0,
    /** 始める途中のセッションに置く文書を受け取る。渡されないか、受け取れなければ null（置かずに始める） */
    receive: (session: Session): Promise<HandedHandoff | null> =>
      new Promise((resolve) => {
        waiting.push({ session, tries: 0, resolve });
        onDue();
      }),
    /** 待ちの 1 つを送る。`send` は、送れなかったら null を返す */
    exchange: async (send: (request: Session) => Promise<{ handoff: (HandedHandoff & { sha256: string }) | null } | null>): Promise<void> => {
      const item = waiting.shift();
      if (item === undefined) return;
      const answer = await send(item.session);
      if (answer === null) {
        item.tries += 1;
        if (item.tries < RECEIVE_TRIES) waiting.push(item);
        else item.resolve(null);
        return;
      }
      const handoff = answer.handoff;
      // 本文と SHA-256 が合わなければ置かない
      item.resolve(handoff === null || sha256Hex(handoff.body) !== handoff.sha256 ? null : { repository: handoff.repository, name: handoff.name, body: handoff.body });
    },
  };
}
