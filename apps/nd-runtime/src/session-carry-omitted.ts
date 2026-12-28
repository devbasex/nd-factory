import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { carryListReply, type CarryListReply, type CarryOmitted } from "@nd-factory/contracts/session-carry";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// 再開用のコピーで引き継がなかったものの一覧（名前・大きさ・理由）を、状態ディレクトリにセッションごとに置く（docs/nd-factory/session-move.md の「上限」）。
// 名前に仕事の中身が出るので、持ち主だけが読める権限で置き、ログにも API への要求にも出さない。エディターの中継（editor.ts）が暗号化して、本人のブラウザーへだけ届ける。
// 移した先の PC が受け取ったもの（received）はコピーを受け取る session-carry-receiver.ts が書いて消し、元の PC に残るもの（left）は session-carry-sender.ts が書き、セッションの削除で消す

/** 元の PC に戻したり、次の PC へ移したりすると、同じセッションの両方がそろうので、置き場を分ける。送り終えたら消す暗号文の置き場（session-carries）とも分ける */
const OMITTED_DIRS = { received: "session-carry-omitted", left: "session-carry-left" } as const;
export type CarryOmittedFrom = keyof typeof OMITTED_DIRS;

export type CarryOmittedStore = {
  /** 一覧を置き換える */
  write(sessionId: string, omitted: readonly CarryOmitted[]): Promise<void>;
  /** 中継で返す答えの形で読む。一覧が無ければ not_found、読めないか形が違えば failed */
  read(sessionId: string): Promise<CarryListReply>;
  remove(sessionId: string): Promise<void>;
};

export function createCarryOmittedStore(dir: string, from: CarryOmittedFrom): CarryOmittedStore {
  const root = join(dir, OMITTED_DIRS[from]);
  const fileOf = (sessionId: string): string => join(root, `${sessionId}.json`);
  return {
    async write(sessionId, omitted) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await writeFileAtomic(fileOf(sessionId), JSON.stringify(omitted), 0o600);
    },
    async read(sessionId) {
      try {
        const text = await readTextOrNull(fileOf(sessionId));
        return text === null ? { ok: false, error: "not_found" } : carryListReply.parse({ ok: true, omitted: JSON.parse(text) });
      } catch {
        // 誤りの文には名前が入りうるので、書き残さない
        return { ok: false, error: "failed" };
      }
    },
    remove: async (sessionId) => await rm(fileOf(sessionId), { force: true }),
  };
}
