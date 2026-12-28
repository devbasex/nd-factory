import type { Readable, Writable } from "node:stream";
import { RPC_ERROR, type RpcMessage, rpcMessage } from "@nd-factory/contracts/runtime-channel";

// 本体とコンテナの部分の通り道（docs/nd-factory/runtime-split.md の「本体とコンテナの通信」）。標準入出力の上の JSON-RPC 2.0 で、
// 1 行に 1 つの要求か応答を流す。どちらの側からも頼める。相手から来る行は信じず、形が違うか長すぎれば通り道を閉じる

/** 1 行の長さの上限。会話の一覧と、1 回に読む本文が収まる長さ */
const LINE_MAX_BYTES = 64 * 1_048_576;

/** 頼みを断る答え。理由は決まった文だけを相手へ返す */
export class RpcRefusal extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** 答えを受けられなかった。`timed_out` は時間切れ、`closed` は通り道が閉じた */
export class RpcUnanswered extends Error {
  readonly reason: "timed_out" | "closed";
  constructor(reason: "timed_out" | "closed") {
    super(reason === "closed" ? "通り道が閉じています" : "相手が時間内に答えませんでした");
    this.reason = reason;
  }
}

export type RpcPeer = {
  /** 相手に頼み、答えを待つ。断られたら `RpcRefusal`、時間切れか通り道が閉じたら `RpcUnanswered` を投げる */
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
  close(): void;
  /** 通り道が閉じた（相手が終わった・`close`・読めない行） */
  readonly closed: Promise<void>;
};

/** `handle` は相手からの頼みを行う。`RpcRefusal` を投げれば断り、ほかを投げれば中の失敗として、中身を伏せて返す */
export function createRpcPeer(input: Readable, output: Writable, handle: (method: string, params: unknown) => Promise<unknown>): RpcPeer {
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let nextId = 1;
  let open = true;
  let settleClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    settleClosed = resolve;
  });
  const close = (): void => {
    if (!open) return;
    open = false;
    for (const { reject } of pending.values()) reject(new RpcUnanswered("closed"));
    pending.clear();
    input.off("data", onData);
    output.end();
    settleClosed();
  };
  const send = (message: RpcMessage): void => {
    if (open) output.write(`${JSON.stringify(message)}\n`);
  };

  const answer = async (id: number, method: string, params: unknown): Promise<void> => {
    try {
      send({ jsonrpc: "2.0", id, result: (await handle(method, params)) ?? null });
    } catch (error) {
      const { code, message } = error instanceof RpcRefusal ? error : { code: RPC_ERROR.internal, message: "行えませんでした" };
      send({ jsonrpc: "2.0", id, error: { code, message } });
    }
  };
  const onLine = (line: string): void => {
    let message: RpcMessage;
    try {
      message = rpcMessage.parse(JSON.parse(line));
    } catch {
      close();
      return;
    }
    if ("method" in message) {
      void answer(message.id, message.method, message.params);
      return;
    }
    // 時間切れの後に届いた答えは捨てる
    const waiting = pending.get(message.id);
    pending.delete(message.id);
    if ("error" in message) waiting?.reject(new RpcRefusal(message.error.code, message.error.message));
    else waiting?.resolve(message.result);
  };

  let parts: Buffer[] = [];
  let size = 0;
  const onData = (chunk: Buffer): void => {
    let from = 0;
    while (open) {
      const end = chunk.indexOf(0x0a, from);
      const part = chunk.subarray(from, end === -1 ? undefined : end);
      parts.push(part);
      size += part.length;
      if (size > LINE_MAX_BYTES) return close();
      if (end === -1) return;
      const line = Buffer.concat(parts).toString("utf8");
      parts = [];
      size = 0;
      from = end + 1;
      onLine(line);
    }
  };
  input.on("data", onData);
  input.on("end", close);
  input.on("error", close);
  input.on("close", close);
  output.on("error", close);

  return {
    request: async (method, params, timeoutMs) => {
      if (!open) throw new RpcUnanswered("closed");
      const id = nextId;
      nextId += 1;
      let timer: NodeJS.Timeout | undefined;
      try {
        return await new Promise<unknown>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          timer = setTimeout(() => reject(new RpcUnanswered("timed_out")), timeoutMs);
          send({ jsonrpc: "2.0", id, method, params });
        });
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
    close,
    closed,
  };
}
