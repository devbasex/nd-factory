import { PassThrough, Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { CarryRestorePass } from "@nd-factory/contracts/runtime-channel/carries";
import type { CarryFacts, CarryPart, CarryRestored } from "@nd-factory/contracts/session-carry";
import { Decrypter } from "age-encryption";
import { IMAGE_RUNTIME } from "./session-containers.ts";
import { CarryRefused } from "./session-carry-git.ts";
import { carryRestoreReply, type CarryRestoreRequest } from "./session-carry-restore.ts";
import type { SessionJobsDeps } from "./session-jobs/area.ts";
import { openCommand } from "./session-jobs/link-streams.ts";

// 受け取った再開用のコピーを開き、セッションのコンテナの中の `session-carry-restore` へ流す（docs/nd-factory/session-move.md の「暗号化」「移した先での戻し方」「本体とコンテナの分け方」）。
// nd ランタイムのコンテナの部分と、コンテナの部分が動かない間の本体が、同じこの実装を使う。受け取りキーの秘密鍵は受けず、このコピー 1 つの鍵だけで開く。
// 復号した中身をどこにも書かない

export type CarryOpenRequest = {
  readonly part: CarryPart;
  /** API から受けた、コピーの事実。一覧と照らす */
  readonly facts: CarryFacts;
  /** このコピーの鍵（age の file key） */
  readonly fileKey: Uint8Array;
};
export type CarryOpening = {
  /** 暗号文の続き。受け取れるまで待つ。もう受けないなら真 */
  write(pass: CarryRestorePass, data: Buffer, end: boolean): Promise<boolean>;
  /** 戻した結果。戻せなければ CarryRefused */
  readonly restored: Promise<CarryRestored>;
  /** 途中ならやめ、コマンドを止めるまで待つ */
  close(): Promise<void>;
};

const refuseBroken = (): never => {
  throw new CarryRefused("invalid", "暗号文が壊れているか、この PC の受け取りキーで開けない");
};

/** 復号した中身の流れ。改ざんされた所まで来ると、流れが誤りで終わる */
async function decrypting(sealed: Readable, fileKey: Uint8Array): Promise<Readable> {
  const opening = new Decrypter();
  opening.addIdentity({ unwrapFileKey: () => fileKey });
  return Readable.fromWeb((await opening.decrypt(Readable.toWeb(sealed) as globalThis.ReadableStream<Uint8Array>)) as ReadableStream);
}

export function openCarry(operate: SessionJobsDeps["operate"], { part, facts, fileKey }: CarryOpenRequest): CarryOpening {
  const closing = new AbortController();
  const { signal } = closing;
  const inputs: Readonly<Record<CarryRestorePass, PassThrough>> = { check: new PassThrough(), restore: new PassThrough() };
  // やめたときの流れの誤りは、下の処理が受ける
  for (const input of Object.values(inputs)) input.on("error", () => undefined);

  // 改ざんは、その所を復号するまで分からない。コンテナへ流し始める前に、終わりまで一度開いて確かめる
  const check = async (): Promise<number> => {
    let bytes = 0;
    const count = async (chunks: AsyncIterable<Uint8Array>): Promise<void> => {
      for await (const chunk of chunks) bytes += chunk.length;
    };
    await decrypting(inputs.check, fileKey)
      .then(async (opened) => await pipeline(opened, count))
      .catch(refuseBroken);
    return bytes;
  };
  const restore = async (bytes: number): Promise<CarryRestored> => {
    signal.throwIfAborted();
    const request: CarryRestoreRequest = { part, bytes, facts };
    const { stream, close } = await openCommand(operate, { session_id: facts.session_id, command: "node", args: [IMAGE_RUNTIME, "session-carry-restore", JSON.stringify(request)] });
    // コンテナの側が途中で終わったら、残りを流さない。成否は答えだけで決める
    const answered = new AbortController();
    const stop = (): void => void close().catch(() => undefined);
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      const feed = async (): Promise<void> => await pipeline(await decrypting(inputs.restore, fileKey), stream, { signal: AbortSignal.any([signal, answered.signal]) });
      const answer = text(stream)
        .catch(() => "")
        .finally(() => answered.abort());
      const [reply] = await Promise.all([answer, feed().catch(() => undefined)]);
      signal.throwIfAborted();
      if (reply === "") throw new CarryRefused("failed", "コピーを戻す処理が、答えずに終わった");
      const read = carryRestoreReply.parse(JSON.parse(reply));
      if ("refused" in read) throw new CarryRefused(read.refused, "コピーを戻せない");
      return read;
    } finally {
      await close().catch(() => undefined);
    }
  };

  const checked = check();
  const restored = checked.then(restore);
  let isOver = false;
  const over = restored.then(() => undefined, () => undefined).then(() => {
    isOver = true;
  });
  /** 確かめ終えて、次の回を受けられる。壊れていれば終わらないので、over と競わせる */
  const passed = new Promise<void>((resolve) => void checked.then(() => resolve(), () => undefined));

  return {
    write: async (pass, data, end) => {
      const input = inputs[pass];
      // 渡した中身を読み取るまで待ち、溜め込まない。途中で終わると、書き込みの答えは来ない
      if (!isOver) await Promise.race([over, new Promise<void>((resolve) => input.write(data, () => resolve()))]);
      if (end) {
        input.end();
        if (pass === "check") await Promise.race([over, passed]);
      }
      return isOver;
    },
    restored,
    close: async () => {
      closing.abort();
      for (const input of Object.values(inputs)) input.destroy();
      await over;
    },
  };
}
