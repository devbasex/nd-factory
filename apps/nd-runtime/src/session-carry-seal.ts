import { createWriteStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { CARRY_PARTS, type CarryOmitted, type CarryPart } from "@nd-factory/contracts/session-carry";
import { Encrypter } from "age-encryption";
import { type CommandResult, type CommandRunner, receiveFile } from "./command.ts";
import type { EditorExec } from "./editor.ts";
import { type CarryFacts, type CarryPacked, carryReply } from "./session-carry.ts";
import { CarryRefused } from "./session-carry-git.ts";

// 再開用のコピーを、一時のコンテナの中でまとめ、宛先の PC の受け取りキーで暗号化する（docs/nd-factory/session-move.md の「暗号化」「コピーを作る時」）。
// コンテナは作業場所を読むだけでマウントし、外とつながらない。中身は標準出力で受けて流しながら暗号化し、暗号化の前のものを PC のディスクに書かない

/** 一時のコンテナが自ら終わる秒。nd ランタイムが途中で落ちても残り続けない */
const HOLD_SECONDS = 1_800;
const PACK_MS = 15 * 60_000;
const SHORT_MS = 60_000;
/** コンテナの中で nd ランタイムの写しを置く場所 */
const RUNTIME = "/tmp/nd-runtime.mjs";

export type CarrySealDeps = {
  readonly docker: CommandRunner;
  /** `docker exec` の標準出力を、文字に直さずに流れで受ける */
  readonly exec: (args: readonly string[]) => Promise<EditorExec>;
  /** 一時のコンテナを裏で起動する `docker` の引数。止まったコンテナが無ければ null */
  readonly containerArgs: (sessionId: string, seconds: number) => Promise<readonly string[] | null>;
  readonly containerName: (sessionId: string) => string;
  /** コンテナの中でまとめる処理を持つ、nd ランタイムの配布物 */
  readonly bundlePath: string;
};

/** 分ごとの、暗号文のファイル・その大きさ・外したもの */
export type SealedCarry = Readonly<Record<CarryPart, { readonly file: string; readonly bytes: number; readonly omitted: readonly CarryOmitted[] }>>;

/** 前の一時のコンテナを消す。無ければ何もしない */
export const removeCarryContainer = async ({ docker, containerName }: Pick<CarrySealDeps, "docker" | "containerName">, sessionId: string): Promise<void> => {
  await docker(["rm", "--force", containerName(sessionId)], { timeoutMs: SHORT_MS }).catch(() => null);
};

export async function sealCarry(deps: CarrySealDeps, { facts, recipients, out, signal }: { readonly facts: CarryFacts; readonly recipients: readonly string[]; readonly out: string; readonly signal: AbortSignal }): Promise<SealedCarry> {
  const name = deps.containerName(facts.session_id);
  // 出力には作業場所の中身が混ざりうるので、誤りの文に入れない
  const must = async (args: readonly string[], timeoutMs: number, input?: string): Promise<CommandResult> => {
    const result = await deps.docker(args, { timeoutMs, signal, ...(input === undefined ? {} : { input }) });
    if (result.code !== 0) throw new CarryRefused("failed", `docker ${args[0] ?? ""} が終了コード ${result.code} で終わった`);
    return result;
  };

  const encrypt = async (packed: CarryPacked[CarryPart], file: string): Promise<number> => {
    const encrypter = new Encrypter();
    for (const recipient of recipients) encrypter.addRecipient(recipient);
    const { stream, kill } = await deps.exec(["exec", name, "cat", packed.file]);
    // 使わない標準入力を先に閉じる。開いたままだと、`docker exec` が終わったときに、読み終える前の流れが壊れる
    stream.end();
    let read = 0;
    const counted = async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        read += chunk.length;
        yield new Uint8Array(chunk);
      }
    };
    signal.addEventListener("abort", kill, { once: true });
    try {
      const sealed = await encrypter.encrypt(Readable.toWeb(Readable.from(counted())) as globalThis.ReadableStream<Uint8Array>);
      await pipeline(Readable.fromWeb(sealed as ReadableStream), createWriteStream(file, { mode: 0o600 }), { signal });
    } finally {
      signal.removeEventListener("abort", kill);
      kill();
    }
    // 途中で切れても流れは普通に終わるので、大きさで見分ける
    if (read !== packed.bytes) throw new CarryRefused("failed", "まとめた中身を最後まで受け取れない");
    return (await stat(file)).size;
  };

  const args = await deps.containerArgs(facts.session_id, HOLD_SECONDS);
  if (args === null) throw new CarryRefused("failed", "止まったセッションのコンテナが無い");
  await removeCarryContainer(deps, facts.session_id);
  try {
    await must(args, SHORT_MS);
    const runtime = await readFile(deps.bundlePath, "utf8");
    await must(["exec", "--interactive", name, "sh", "-c", receiveFile("600"), "sh", RUNTIME, String(Buffer.byteLength(runtime))], SHORT_MS, runtime);
    const { stdout } = await must(["exec", name, "node", RUNTIME, "session-carry", JSON.stringify(facts)], PACK_MS);
    const reply = carryReply.parse(JSON.parse(stdout));
    if ("refused" in reply) throw new CarryRefused(reply.refused, "コピーをまとめられない");
    const sealed = async (part: CarryPart): Promise<SealedCarry[CarryPart]> => {
      const file = join(out, `${part}.age`);
      return { file, bytes: await encrypt(reply[part], file), omitted: reply[part].omitted };
    };
    const [first, rest] = CARRY_PARTS;
    return { first: await sealed(first), rest: await sealed(rest) };
  } finally {
    await removeCarryContainer(deps, facts.session_id);
  }
}
