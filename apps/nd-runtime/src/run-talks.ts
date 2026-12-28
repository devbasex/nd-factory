import type { HeartbeatResponse, RunTalkChunkRequest, RunTalkChunkResponse } from "@nd-factory/contracts/machine-endpoint";
import { sha256Hex } from "./tail.ts";

// 実行の会話（ndf run と ndf supervisor が工程の中で呼ぶ AI の会話）の会話ログを、持ち主が進捗のパネルで開いている間だけ送る（#1458。
// docs/nd-factory/detail/session-queues.md の「実行の会話の履歴」）。どの会話を開いたかとサーバーが次に受ける位置は、ハートビートの応答で受ける。
// 送るのは、セッションのキューの読み取りで覚えた、その会話の会話ログのパスが分かるものだけ

type Viewed = NonNullable<HeartbeatResponse["run_talk_viewed"]>;

/** 新しく書かれたかを読み直す間隔（ミリ秒）。フロントが読み直す間隔と同じ */
const READ_EVERY_MS = 2_000;

export type RunTalkSenderDeps = {
  /** セッションの、実行の会話の会話ログのパス（コンテナの会話ログの置き場の下）。まだ知らなければ null */
  readonly pathOf: (sessionId: string, talk: string) => string | null;
  /** 会話ログを offset から 1 チャンク読む。読めなければ投げる */
  readonly read: (sessionId: string, path: string, offset: number) => Promise<{ body: Uint8Array; missing: "gone" | "outside" | null }>;
  /** 収集コンテナが、会話ログの実パスを置き場の外かリンクと見た。次のキューの読み取りで、要約に印を付ける */
  readonly outside: (sessionId: string, talk: string) => void;
  readonly now: () => number;
};

export type RunTalkSender = {
  /** ハートビートの応答の run_talk_viewed を受ける。載っていなければ undefined を渡し、送るのをやめる */
  accept(viewed: Viewed | undefined): void;
  /** 今読んで送ってよいか */
  due(): boolean;
  /** 次に送るチャンクを読む。送るものが無ければ null */
  next(): Promise<RunTalkChunkRequest | null>;
  /** 送った結果を受ける。応答が無い（送れなかった）ときは null */
  sent(response: RunTalkChunkResponse | null): void;
};

export function createRunTalkSender(deps: RunTalkSenderDeps): RunTalkSender {
  let viewed: Viewed | null = null;
  let readAtMs = 0;
  const same = (a: Viewed | null, b: Viewed): boolean => a !== null && a.session_id === b.session_id && a.talk === b.talk;
  return {
    accept(next) {
      if (next === undefined) {
        viewed = null;
        return;
      }
      // 別の会話を開いたら、待たずに読む。同じ会話なら、サーバーの位置を使う
      if (!same(viewed, next)) readAtMs = 0;
      viewed = next;
    },
    due() {
      return viewed !== null && deps.now() >= readAtMs;
    },
    async next() {
      const target = viewed;
      if (target === null) return null;
      readAtMs = deps.now() + READ_EVERY_MS;
      const path = deps.pathOf(target.session_id, target.talk);
      if (path === null) return null;
      const read = await deps.read(target.session_id, path, target.offset).catch(() => null);
      if (read?.missing === "outside") deps.outside(target.session_id, target.talk);
      if (read === null || read.body.length === 0) return null;
      return { session_id: target.session_id, talk: target.talk, offset: target.offset, length: read.body.length, sha256: sha256Hex(read.body), body: Buffer.from(read.body).toString("base64") };
    },
    sent(response) {
      if (response === null || viewed === null) return;
      if (response.result === "closed") {
        viewed = null;
        return;
      }
      viewed = { ...viewed, offset: response.next_offset };
      // 続きがあるかもしれないので、受けたらすぐ次を読む
      if (response.result === "stored") readAtMs = 0;
    },
  };
}
