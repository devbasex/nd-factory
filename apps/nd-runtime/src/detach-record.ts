import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type DetachAnswer, detachAnswer, type DetachChange, detachChange, detachChoice } from "@nd-factory/contracts/rows/local/machine-detaches";
import { githubRepo } from "@nd-factory/contracts/values";
import { z } from "zod";
import { choicesOf, type Leftover, type LeftoverChoice } from "./detach-changes.ts";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// フロントで選んだ答えと、切り離しの進みの控え（状態ディレクトリの detach.json）。常駐・残りを消すプロセス・端末の detach が、これで続きを引き継ぐ
// （docs/nd-factory/detail/pc-stops.md の「フロントからの切り離し」）

const DETACH_FILE = "detach.json";
/** 数える・残す・消すを、1 つのプロセスだけが行うためのロック */
export const DETACH_LOCK = "detach.lock";
const PATH_MAX = 300;

const settledChange = detachAnswer.pick({ change_id: true, digest: true }).extend({ choice: detachChoice });
export const detachRecord = z.strictObject({
  detach_id: z.string(),
  /** saving は答えのとおりに残している、removing は残し終えて PC から消している */
  stage: z.enum(["saving", "removing"]),
  answers: z.array(detachAnswer),
  /** 残し終えた変更と、そのときの中身の要約値 */
  settled: z.array(settledChange),
});
export type DetachRecord = z.infer<typeof detachRecord>;

/** 控えを読む。無いか読めなければ null（答えを使わず、消し始めない） */
export async function readDetachRecord(dir: string): Promise<DetachRecord | null> {
  try {
    return detachRecord.parse(JSON.parse((await readTextOrNull(join(dir, DETACH_FILE))) ?? "null"));
  } catch {
    return null;
  }
}
export const writeDetachRecord = async (dir: string, record: DetachRecord): Promise<void> => await writeFileAtomic(join(dir, DETACH_FILE), `${JSON.stringify(record)}\n`, 0o600);
export const removeDetachRecord = async (dir: string): Promise<void> => await rm(join(dir, DETACH_FILE), { force: true });

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const changeIdOf = (item: Leftover): string => sha256(item.key);
const digestOf = (item: Leftover): string => sha256(item.digest);

/** サーバーへ送る 1 件 */
export const changeOf = (item: Leftover): DetachChange =>
  detachChange.parse({
    change_id: changeIdOf(item),
    session_id: item.sessionId,
    repository: githubRepo.safeParse(item.repository).data ?? null,
    kind: item.kind,
    path: item.path.slice(0, PATH_MAX),
    choices: choicesOf(item),
    unknown: item.unknown,
    changes: item.changes,
    commits: item.commits,
    stashes: item.stashes,
    digest: digestOf(item),
  });

/** フロントで選んだ残し方。確かめたときと数か中身が違うか、選べない残し方なら undefined */
export function answeredChoice(answers: readonly DetachAnswer[], item: Leftover): LeftoverChoice | undefined {
  const answer = answers.find(({ change_id }) => change_id === changeIdOf(item));
  const isSame = answer !== undefined && answer.digest === digestOf(item) && answer.changes === item.changes && answer.commits === item.commits && answer.stashes === item.stashes;
  return isSame && choicesOf(item).includes(answer.choice) ? answer.choice : undefined;
}

/** 今の中身のまま済ませてある残し方。無ければ undefined */
export const settledChoice = (record: DetachRecord | null, item: Leftover): LeftoverChoice | undefined => record?.settled.find(({ change_id, digest }) => change_id === changeIdOf(item) && digest === digestOf(item))?.choice;

/** 済ませた残し方を足した控え */
export const withSettled = (record: DetachRecord, item: Leftover, choice: LeftoverChoice): DetachRecord => ({
  ...record,
  settled: [...record.settled.filter(({ change_id }) => change_id !== changeIdOf(item)), { change_id: changeIdOf(item), digest: digestOf(item), choice }],
});
