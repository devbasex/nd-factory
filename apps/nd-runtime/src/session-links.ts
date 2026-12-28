import type { SessionJobName, SessionJobParams, SessionJobResult, SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { LINK_ITEM_MAX_BYTES, type SessionLinkItem, type SessionLinkTarget } from "@nd-factory/contracts/runtime-channel/editor";
import { RpcUnanswered } from "./rpc-peer.ts";
import type { JobPart } from "./session-jobs.ts";

// セッションのつなぎの、本体の側（docs/nd-factory/detail/session-editor.md の「本体とコンテナの分け方」）。エディターのファイルの操作・手元の Chrome の口・ターミナルの
// シェルを、nd ランタイムのコンテナの部分に開かせ、項目を運ぶ。コンテナの部分が動かないか、つなぎの仕事を名乗らなければ、本体の中の同じ実装で開く。
// 開いた側だけが中身を持つので、開いた後は、終わるまで同じ側に頼む

const LINK_JOBS = ["session_link_open", "session_link_send", "session_link_receive", "session_link_close"] as const satisfies readonly SessionJobName[];
type LinkJobs = Pick<SessionJobs, (typeof LINK_JOBS)[number]>;

/** 届いた項目。data は base64 を開いたもの */
export type LinkItem = { readonly channel: number; readonly data: Uint8Array; readonly note: SessionLinkItem["note"] };
/** `lost` は、開いた側の通り道が切れたか、項目を運べず、つなぎごと失われた。`code` はシェルの終了コード */
export type LinkEnd = { readonly lost: boolean; readonly code: number | null };

type SessionLinkUse = {
  readonly onItem: (item: LinkItem) => void;
  /** 中身が終わったか失われた。1 回だけ呼ぶ。こちらから close を呼んだ後は呼ばない */
  readonly onEnd: (end: LinkEnd) => void;
  /** 項目を渡してよくなるまで待つ。相手が受け取れない間は続きを頼まず、中身を溜め込まない */
  readonly ready?: () => Promise<void>;
};
export type SessionLink = {
  /** 項目を送る。終わった後は捨てる。大きすぎれば送らずに偽を返す */
  send(channel: number, data: Uint8Array): boolean;
  /** 止める。シェルか子のプロセスを終え残したら偽 */
  close(): Promise<boolean>;
};
export type SessionLinks = {
  /** 開けなければ SessionLinkError を投げる */
  open(target: SessionLinkTarget, use: SessionLinkUse): Promise<SessionLink>;
};

export class SessionLinkError extends Error {
  readonly reason: "endpoint" | "failed";
  constructor(reason: "endpoint" | "failed") {
    super("セッションのコンテナの中身を開けない");
    this.reason = reason;
  }
}

export function createSessionLinks(part: JobPart, local: LinkJobs): SessionLinks {
  const work = <N extends (typeof LINK_JOBS)[number]>(name: N) => async (params: SessionJobParams<N>): Promise<SessionJobResult<N>> => await part.work(name, params);
  const remote: LinkJobs = { session_link_open: work("session_link_open"), session_link_send: work("session_link_send"), session_link_receive: work("session_link_receive"), session_link_close: work("session_link_close") };

  let lastId = 0;
  /** 開いた側。答えを受けられなければ、開きかけを止めさせて、本体で開き直す */
  const openOn = async (link_id: number, target: SessionLinkTarget): Promise<LinkJobs> => {
    let side = local;
    let opened: SessionJobResult<"session_link_open"> | null = null;
    if (LINK_JOBS.every((name) => part.works(name))) {
      opened = await remote.session_link_open({ link_id, target }).catch(() => null);
      if (opened !== null) side = remote;
      // 通り道は開いたままのことがあるので、コンテナの部分に開いたものを残さない
      else void remote.session_link_close({ link_id }).catch(() => undefined);
    }
    opened ??= await local.session_link_open({ link_id, target });
    if (opened.error !== null) throw new SessionLinkError(opened.error);
    return side;
  };

  return {
    open: async (target, { onItem, onEnd, ready }) => {
      // 一度使った ID は使い回さない。コンテナの部分が替わった後に、前のつなぎの ID で別のつなぎを指さない
      lastId += 1;
      const link_id = lastId;
      const side = await openOn(link_id, target);
      let isOver = false;
      const close = async (): Promise<boolean> => {
        isOver = true;
        return await side.session_link_close({ link_id }).then(
          ({ clean }) => clean,
          // 通り道が切れていれば、本体が、開いていた実行をすべて止めている（docker-operations/streams.ts）。ほかの失敗では、止まったか分からない
          (error: unknown) => error instanceof RpcUnanswered && error.reason === "closed",
        );
      };
      /** 運べなかった。欠けたまま続けず、開いた側の中身を止めて、失われたと知らせる */
      const lose = (): void => {
        if (isOver) return;
        void close();
        onEnd({ lost: true, code: null });
      };
      const pump = async (): Promise<LinkEnd> => {
        for (;;) {
          const { items, end } = await side.session_link_receive({ link_id });
          for (const { channel, data, note } of items) {
            await ready?.();
            if (!isOver) onItem({ channel, data: Buffer.from(data, "base64"), note });
          }
          if (end !== null) return { lost: false, code: end.code };
        }
      };
      void pump().then((end) => {
        if (isOver) return;
        isOver = true;
        onEnd(end);
      }, lose);
      return {
        send: (channel, data) => {
          if (data.length > LINK_ITEM_MAX_BYTES) return false;
          if (!isOver) side.session_link_send({ link_id, item: { channel, data: Buffer.from(data).toString("base64") } }).catch(lose);
          return true;
        },
        close,
      };
    },
  };
}
