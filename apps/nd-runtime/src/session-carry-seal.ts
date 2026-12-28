import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import type { CarrySealRead } from "@nd-factory/contracts/runtime-channel/carries";
import { commandOutcome } from "@nd-factory/contracts/runtime-channel/command";
import { streamOpened } from "@nd-factory/contracts/runtime-channel/editor";
import { CARRY_PARTS, type CarryFacts, type CarryPart } from "@nd-factory/contracts/session-carry";
import { Encrypter } from "age-encryption";
import { type CarryPacked, carryReply } from "./session-carry.ts";
import { CarryRefused } from "./session-carry-git.ts";
import type { SessionJobsDeps } from "./session-jobs/area.ts";
import { operatedStream } from "./session-jobs/link-streams.ts";

// 再開用のコピーを、一時のコンテナの中でまとめ、宛先の PC の受け取りキーで暗号化する（docs/nd-factory/session-move.md の「暗号化」「コピーを作る時」「本体とコンテナの分け方」）。
// nd ランタイムのコンテナの部分と、コンテナの部分が動かない間の本体が、同じこの実装を使う。一時のコンテナは Docker の決めた操作で頼み、
// 中身は標準出力で受けて流しながら暗号化し、暗号化の前のものをどこにも書かない

type Operate = SessionJobsDeps["operate"];
export type CarrySealRequest = { readonly facts: CarryFacts; readonly recipients: readonly string[] };

/** 決めた操作の答えを待つ長さ。本体の側のそれぞれの上限より長くする */
const CONTROL_MS = 5 * 60_000;
const PACK_MS = 20 * 60_000;

/** まとめた中身 1 つを読みながら暗号化する */
async function* encrypting(operate: Operate, sessionId: string, packed: CarryPacked[CarryPart], recipients: readonly string[]): AsyncGenerator<Buffer> {
  const encrypter = new Encrypter();
  for (const recipient of recipients) encrypter.addRecipient(recipient);
  const { stream_id } = streamOpened.parse(await operate({ name: "carry_container_read", session_id: sessionId, file: packed.file }, CONTROL_MS));
  const { stream, close } = operatedStream(operate, stream_id);
  // 使わない標準入力を先に閉じる。開いたままだと、`docker exec` が終わったときに、読み終える前の流れが壊れる
  stream.end();
  let read = 0;
  const counted = async function* (): AsyncGenerator<Uint8Array> {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      read += chunk.length;
      yield new Uint8Array(chunk);
    }
  };
  try {
    const sealed = await encrypter.encrypt(Readable.toWeb(Readable.from(counted())) as globalThis.ReadableStream<Uint8Array>);
    for await (const chunk of Readable.fromWeb(sealed as ReadableStream) as AsyncIterable<Uint8Array>) yield Buffer.from(chunk);
  } finally {
    await close().catch(() => undefined);
  }
  // 途中で切れても流れは普通に終わるので、大きさで見分ける
  if (read !== packed.bytes) throw new CarryRefused("failed", "まとめた中身を最後まで受け取れない");
}

/** 暗号文を、最初の分・後の分の順に返す。続きを頼まれるまで進めない。`signal` が止まるか途中でやめたら、一時のコンテナを消して終わる */
export async function* sealCarry(operate: Operate, { facts, recipients }: CarrySealRequest, signal: AbortSignal): AsyncGenerator<Exclude<CarrySealRead, { state: "waiting" | "refused" }>> {
  const { session_id } = facts;
  try {
    await operate({ name: "carry_container_create", session_id }, CONTROL_MS);
    signal.throwIfAborted();
    const outcome = commandOutcome.parse(await operate({ name: "carry_container_pack", facts }, PACK_MS));
    signal.throwIfAborted();
    if ("error" in outcome || outcome.code !== 0) throw new CarryRefused("failed", "まとめる処理が、答えずに終わった");
    const packed = carryReply.parse(JSON.parse(outcome.stdout));
    if ("refused" in packed) throw new CarryRefused(packed.refused, "コピーをまとめられない");
    for (const part of CARRY_PARTS) {
      for await (const chunk of encrypting(operate, session_id, packed[part], recipients)) yield { state: "data", part, data: chunk.toString("base64") };
    }
    yield { state: "sealed", omitted: { first: packed.first.omitted, rest: packed.rest.omitted } };
  } finally {
    await operate({ name: "carry_container_remove", session_id }, CONTROL_MS).catch(() => undefined);
  }
}
