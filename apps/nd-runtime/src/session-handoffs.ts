import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type SessionHandoffDocument, type SessionInstruction, type SessionProject } from "@nd-factory/contracts/machine-endpoint";
import { handoffBody, handoffFacts, handoffName, SESSION_HANDOFF_BODY_MAX, SESSION_HANDOFF_PURPOSE_MAX, SESSION_HANDOFFS_MAX } from "@nd-factory/contracts/rows/local";
import type { SessionJobResult } from "@nd-factory/contracts/runtime-channel";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { RELAY_ROOT } from "./collect.ts";
import { isErrno, writeFileAtomic } from "./state.ts";
import { createSessionSender } from "./session-sender.ts";
import { sha256Hex } from "./tail.ts";

// 前のセッションから続ける（docs/nd-factory/detail/session-handoffs.md の「前のセッションから続ける」）の nd ランタイムの側。
// コンテナの中の hook が、clone の .ndf/handoff/ の直下の引継ぎ文書を共有ディレクトリへ写し（noteHandoffs）、nd ランタイムの
// コンテナの部分がそれを読み（readHandoffNote）、本体が変わったものだけを API へ送る（createHandoffSender）。始める段階 handoff では、
// 選ばれた文書を API から受け取る（createHandoffReceiver）。本文はログにも記録にも出さない

/** 共有ディレクトリに hook が書く、写しのファイル */
export const HANDOFFS_FILE = "handoffs.json";
/** リポジトリを取得する場所（session.sh の clone_dir と同じ） */
const WORK = "/work";
/** clone の中の引継ぎ文書の置き場（NDF の決まり） */
const HANDOFF_DIR = ".ndf/handoff";
/** 本体から写しを読む上限（ミリ秒） */
const READ_TIMEOUT_MS = 10_000;
/** 読めなかった印 */
const UNREAD = Symbol("unread");
/** 受け取りを試す回数 */
const RECEIVE_TRIES = 3;

/** hook が書く写し。本文の SHA-256 は、読む側（nd ランタイム）が計算し直す。too_large は、大きさか数の上限で送らなかった文書の数。unread は、フォルダーか文書を読めず、載せられなかったものがある印 */
const handoffNote = z.strictObject({
  handoffs: z.array(z.strictObject({ ...handoffFacts.shape, body: handoffBody })).max(SESSION_HANDOFFS_MAX),
  too_large: z.int().min(0),
  unread: z.literal(true).optional(),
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

/** 失敗のうち、本当に無い（ENOENT）ものを null にする。ほかは「読めない」で、無いとは扱わない */
const absentOrUnread = (error: unknown): null | typeof UNREAD => (isErrno(error, "ENOENT") ? null : UNREAD);

/** リポジトリ 1 つの clone の、写す引継ぎ文書。置き場が無ければ空。置き場か文書を読めなければ unread を真にする */
async function repositoryHandoffs(repository: string, work: string): Promise<{ docs: HandoffNote["handoffs"]; tooLarge: number; unread: boolean }> {
  const dir = join(work, repository.slice(repository.indexOf("/") + 1), HANDOFF_DIR);
  const files = await readdir(dir).catch(absentOrUnread);
  const docs: HandoffNote["handoffs"] = [];
  let tooLarge = 0;
  let unread = files === UNREAD;
  for (const file of (files === UNREAD || files === null ? [] : files).filter(isHandoffFile).sort()) {
    const path = join(dir, file);
    // リンクとディレクトリは追わない
    const stat = await lstat(path).catch(absentOrUnread);
    const body = stat === UNREAD || stat?.isFile() !== true ? null : await readFile(path, "utf8").catch(absentOrUnread);
    if (stat === UNREAD || body === UNREAD) unread = true;
    if (body === null || body === UNREAD) continue;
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
  return { docs, tooLarge, unread };
}

/** 写しを組む。主リポジトリとサブリポジトリの順に、1 セッション SESSION_HANDOFFS_MAX 個まで。超えた分は too_large に数え、読めないものがあれば unread を付ける */
export async function collectHandoffs(project: SessionProject, work: string = WORK): Promise<HandoffNote> {
  const all: HandoffNote["handoffs"] = [];
  let tooLarge = 0;
  let unread = false;
  for (const { github_repo } of project.repositories) {
    const found = await repositoryHandoffs(github_repo, work);
    all.push(...found.docs);
    tooLarge += found.tooLarge;
    unread ||= found.unread;
  }
  return { handoffs: all.slice(0, SESSION_HANDOFFS_MAX), too_large: tooLarge + Math.max(0, all.length - SESSION_HANDOFFS_MAX), ...(unread ? { unread: true as const } : {}) };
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

/** セッションの共有ディレクトリのファイルを読む。無いか読めなければ null */
export type RelayFileReader = (sessionId: string, file: string) => Promise<string | null>;

/** 本体から、共有ディレクトリのボリュームをマウントしたコンテナで読む */
export const createRelayFileReader =
  (docker: CommandRunner, containerOf: () => string, signal?: AbortSignal): RelayFileReader =>
  async (sessionId, file) => {
    const result = await docker(["exec", containerOf(), "cat", `${RELAY_ROOT}/${sessionId}/${file}`], { timeoutMs: READ_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    return result?.code === 0 ? result.stdout : null;
  };

/**
 * セッションの共有ディレクトリの写しを読み、本文の SHA-256 を計算する。まだ無い・読めない・形が違えば null（送らない。サーバーの写しは前のまま）。
 * 写さなかったものか読めないものがあれば、全部ではない印（complete が false）を付ける
 */
export async function readHandoffNote(readFile: RelayFileReader, sessionId: string): Promise<SessionJobResult<"read_handoffs">> {
  const text = await readFile(sessionId, HANDOFFS_FILE);
  if (text === null) return null;
  try {
    const { handoffs, too_large, unread } = handoffNote.parse(JSON.parse(text));
    return { handoffs: handoffs.map((doc) => ({ ...doc, sha256: sha256Hex(doc.body) })), too_large, ...(unread === true || too_large > 0 ? { complete: false as const } : {}) };
  } catch {
    return null;
  }
}

/** 送る一覧。complete が false なら、全部ではない */
export type HandoffList = { readonly handoffs: readonly SessionHandoffDocument[]; readonly complete?: false | undefined };

/** 送る写しの控え。セッションごとに、最後に読んだ全部と、最後に送り終えた全部を持つ（メモリ。起こし直した後に 1 回は送る。同じ中身はサーバーが書かない） */
export function createHandoffSender() {
  return createSessionSender("list", ({ handoffs, complete }: HandoffList): string =>
    JSON.stringify([complete ?? true, handoffs.map(({ repository, name, purpose, written_at, sha256 }) => [repository, name, purpose, written_at, sha256])]),
  );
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
