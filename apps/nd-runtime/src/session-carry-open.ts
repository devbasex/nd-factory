import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { CarryPart } from "@nd-factory/contracts/session-carry";
import { Decrypter } from "age-encryption";
import type { EditorExec } from "./editor.ts";
import type { CarryFacts } from "./session-carry.ts";
import { CarryRefused } from "./session-carry-git.ts";
import { type CarryRestored, carryRestoreReply, type CarryRestoreRequest } from "./session-carry-restore.ts";

// 受け取った再開用のコピーを、この PC の受け取りキーで開き、コンテナの中の `session-carry-restore` へ流す（docs/nd-factory/session-move.md の「暗号化」「移した先での戻し方」）。
// 秘密鍵はコンテナへ渡さず、復号した中身を PC のディスクに書かない。呼ぶのは session-carry-receiver.ts

export type CarryOpenDeps = {
  /** `docker exec` の標準入出力を、文字に直さずに流れで受け渡す */
  readonly exec: (args: readonly string[]) => Promise<EditorExec>;
  /** 作業場所と会話ログの置き場をマウントした、動いているコンテナの名前 */
  readonly container: string;
  /** コンテナの中の、nd ランタイムの配布物のパス */
  readonly runtime: string;
};
export type CarryOpenOptions = {
  readonly part: CarryPart;
  /** 受け取った暗号文のファイル */
  readonly file: string;
  /** この PC の受け取りキーの秘密鍵 */
  readonly identity: string;
  /** API から受けた、コピーの事実。一覧と照らす */
  readonly facts: CarryFacts;
  readonly signal: AbortSignal;
};

const refuseBroken = (): never => {
  throw new CarryRefused("invalid", "暗号文が壊れているか、この PC の受け取りキーで開けない");
};

/** 復号した中身の流れ。改ざんされた所まで来ると、流れが誤りで終わる */
async function decrypting(file: string, identity: string): Promise<Readable> {
  const opening = new Decrypter();
  opening.addIdentity(identity);
  const source = createReadStream(file);
  const opened = await opening.decrypt(Readable.toWeb(source) as globalThis.ReadableStream<Uint8Array>).catch(() => {
    source.destroy();
    return refuseBroken();
  });
  return Readable.fromWeb(opened as ReadableStream);
}

export async function openCarry({ exec, container, runtime }: CarryOpenDeps, { part, file, identity, facts, signal }: CarryOpenOptions): Promise<CarryRestored> {
  // 改ざんは、その所を復号するまで分からない。コンテナへ流し始める前に、終わりまで一度開いて確かめる
  let bytes = 0;
  const count = async (chunks: AsyncIterable<Uint8Array>): Promise<void> => {
    for await (const chunk of chunks) bytes += chunk.length;
  };
  await pipeline(await decrypting(file, identity), count, { signal }).catch((error: unknown) => (signal.aborted ? Promise.reject(error) : refuseBroken()));

  const request: CarryRestoreRequest = { part, bytes, facts };
  const { stream, kill } = await exec(["exec", "--interactive", container, "node", runtime, "session-carry-restore", JSON.stringify(request)]);
  signal.addEventListener("abort", kill, { once: true });
  try {
    // コンテナの側が途中で終われば、送りも受けも誤りで終わる。成否は答えだけで決める
    const [reply] = await Promise.all([text(stream).catch(() => ""), pipeline(await decrypting(file, identity), stream, { signal }).catch(() => undefined)]);
    signal.throwIfAborted();
    if (reply === "") throw new CarryRefused("failed", "コピーを戻す処理が、答えずに終わった");
    const answer = carryRestoreReply.parse(JSON.parse(reply));
    if ("refused" in answer) throw new CarryRefused(answer.refused, "コピーを戻せない");
    return answer;
  } finally {
    signal.removeEventListener("abort", kill);
    kill();
  }
}
