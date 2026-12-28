import { createReadStream } from "node:fs";
import { type FileHandle, open as openFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerOperation, SessionJobName, SessionJobParams, SessionJobResult, SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { CarryRestorePass } from "@nd-factory/contracts/runtime-channel/carries";
import { commandOutcome } from "@nd-factory/contracts/runtime-channel/command";
import { CARRY_PARTS, CARRY_SEALED_BYTES_MAX, type CarryFacts, type CarryOmitted, type CarryPart, type CarryRestored } from "@nd-factory/contracts/session-carry";
import { Decrypter } from "age-encryption";
import { orAbort } from "./session-carry-asks.ts";
import { CarryRefused } from "./session-carry-git.ts";
import type { CarrySealRequest } from "./session-carry-seal.ts";
import type { JobPart } from "./session-jobs.ts";

// 再開用のコピーの中身の扱いの、本体の側（docs/nd-factory/session-move.md の「本体とコンテナの分け方」）。まとめて暗号化する仕事と、開いて戻す仕事を
// nd ランタイムのコンテナの部分に頼み、暗号文のファイルを受け渡す。コンテナの部分が動かないか、仕事を名乗らなければ、本体の中の同じ実装で行う。
// 受け取りキーの秘密鍵はここだけで使い、コンテナの部分へは、開くコピー 1 つの鍵だけを渡す

const CARRY_JOBS = ["carry_seal_open", "carry_seal_read", "carry_restore_open", "carry_restore_write", "carry_restore_read", "carry_close"] as const satisfies readonly SessionJobName[];
type CarryJobs = Pick<SessionJobs, (typeof CARRY_JOBS)[number]>;

/** 分ごとの、暗号文のファイル・その大きさ・外したもの */
type SealedCarry = Readonly<Record<CarryPart, { readonly file: string; readonly bytes: number; readonly omitted: readonly CarryOmitted[] }>>;

export type CarryWorkDeps = {
  readonly part: JobPart;
  readonly local: CarryJobs;
  /** Docker の決めた操作を、本体が直に行う */
  readonly operate: (operation: DockerOperation) => Promise<unknown>;
};
export type CarryWork = {
  /** 止まったセッションの中身をまとめて暗号化し、`out` に置く。終わったら一時のコンテナは無い。できなければ CarryRefused を投げる */
  seal(request: CarrySealRequest & { readonly out: string; readonly signal: AbortSignal }): Promise<SealedCarry>;
  /** 受け取った暗号文のファイルを `identity`（この PC の受け取りキーの秘密鍵）で開き、動いているコンテナの作業場所へ戻す。できなければ CarryRefused を投げる */
  open(request: { readonly part: CarryPart; readonly file: string; readonly identity: string; readonly facts: CarryFacts; readonly signal: AbortSignal }): Promise<CarryRestored>;
  /** 前の起動が残した一時のコンテナを消す */
  sweep(sessionId: string): Promise<void>;
};

/** コンテナの部分が仕事の答えを返さなかった。中身の断りではないので、本体で始めからやり直せる */
class PartLost extends Error {}

/** 1 回に読む暗号文の長さ。base64 にして、仕事の引数の上限に収まる */
const SEND_BYTES = 1024 * 1024;
/** 前の戻すコマンドが終わるのを待つ長さ */
const SETTLE_MS = 120_000;
/** 標準入力が閉じて終わる途中の、前の戻すコマンドを待つ。同じ置き場を使うので、並べて動かさない。`[s]` は、この文自身に当たらないようにするため */
const AWAIT_RESTORE_END = 'while pgrep -f "[s]ession-carry-restore" > /dev/null; do sleep 1; done';

/** 秘密鍵で、コピー 1 つの鍵（age の file key）だけを取り出す。見出しの改ざんも、ここで分かる */
async function fileKeyOf(file: string, identity: string): Promise<string> {
  const handle = await openFile(file);
  try {
    // 見出しは、宛先ごとの行と、最後の `--- <MAC>` の行
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(SEND_BYTES), 0, SEND_BYTES, 0);
    const last = buffer.subarray(0, bytesRead).indexOf("\n--- ");
    const end = buffer.subarray(0, bytesRead).indexOf("\n", last + 1);
    if (last === -1 || end === -1) throw new Error("見出しが無い");
    const opening = new Decrypter();
    opening.addIdentity(identity);
    return Buffer.from(await opening.decryptHeader(new Uint8Array(buffer.subarray(0, end + 1)))).toString("base64");
  } catch {
    throw new CarryRefused("invalid", "暗号文が壊れているか、この PC の受け取りキーで開けない");
  } finally {
    await handle.close();
  }
}

export function createCarryWork({ part, local, operate }: CarryWorkDeps): CarryWork {
  const ask = <N extends (typeof CARRY_JOBS)[number]>(name: N) => async (params: SessionJobParams<N>): Promise<SessionJobResult<N>> =>
    await part.work(name, params).catch(() => {
      throw new PartLost("コンテナの部分が答えない");
    });
  const remote: CarryJobs = {
    carry_seal_open: ask("carry_seal_open"),
    carry_seal_read: ask("carry_seal_read"),
    carry_restore_open: ask("carry_restore_open"),
    carry_restore_write: ask("carry_restore_write"),
    carry_restore_read: ask("carry_restore_read"),
    carry_close: ask("carry_close"),
  };

  let lastId = 0;
  /** 1 つの仕事を、終わるまで片方の側で行う。終わったら、できてもできなくても、途中のものを止めるまで待つ */
  const runOn = async <T>(side: CarryJobs, run: (side: CarryJobs, carry_id: number) => Promise<T>): Promise<T> => {
    lastId += 1;
    const carry_id = lastId;
    try {
      return await run(side, carry_id);
    } finally {
      // 通り道が切れていれば、本体が、開いていた実行を止めている（docker-operations/streams.ts）
      await side.carry_close({ carry_id }).catch(() => undefined);
    }
  };
  /** コンテナの部分に頼み、途中で答えなくなったら（`recover` があればその後に）本体で始めからやり直す */
  const onEither = async <T>(run: (side: CarryJobs, carry_id: number) => Promise<T>, signal: AbortSignal, recover?: () => Promise<void>): Promise<T> => {
    if (CARRY_JOBS.every((name) => part.works(name))) {
      try {
        return await runOn(remote, run);
      } catch (error) {
        if (!(error instanceof PartLost)) throw error;
        signal.throwIfAborted();
        await recover?.();
        signal.throwIfAborted();
      }
    }
    return await runOn(local, run);
  };

  const sweep = async (session_id: string): Promise<void> => void (await operate({ name: "carry_container_remove", session_id }).catch(() => undefined));

  /** 暗号文を受けながらファイルへ書く */
  const receive = async (side: CarryJobs, carry_id: number, files: Readonly<Record<CarryPart, FileHandle>>, signal: AbortSignal): Promise<Record<CarryPart, { bytes: number; omitted: readonly CarryOmitted[] }>> => {
    const bytes = { first: 0, rest: 0 };
    for (;;) {
      const read = await orAbort(side.carry_seal_read({ carry_id }), signal);
      switch (read.state) {
        case "waiting":
          break;
        case "refused":
          throw new CarryRefused(read.reason, "コピーをまとめられない");
        case "data": {
          const data = Buffer.from(read.data, "base64");
          bytes[read.part] += data.length;
          // コンテナの部分から来る長さは信じない。PC のディスクを埋めさせない
          if (bytes[read.part] > CARRY_SEALED_BYTES_MAX[read.part]) throw new CarryRefused("too_large", "暗号文が上限を超えた");
          await files[read.part].appendFile(data);
          break;
        }
        case "sealed":
          if (CARRY_PARTS.some((one) => bytes[one] === 0)) throw new CarryRefused("failed", "暗号文が届いていない");
          return { first: { bytes: bytes.first, omitted: read.omitted.first }, rest: { bytes: bytes.rest, omitted: read.omitted.rest } };
      }
    }
  };

  return {
    seal: async ({ facts, recipients, out, signal }) => {
      const paths = { first: join(out, "first.age"), rest: join(out, "rest.age") };
      const seal = async (side: CarryJobs, carry_id: number): Promise<SealedCarry> => {
        await using opened = new AsyncDisposableStack();
        const files = { first: opened.use(await openFile(paths.first, "w", 0o600)), rest: opened.use(await openFile(paths.rest, "w", 0o600)) };
        await orAbort(side.carry_seal_open({ carry_id, facts, recipients: [...recipients] }), signal);
        const { first, rest } = await receive(side, carry_id, files, signal);
        return { first: { file: paths.first, ...first }, rest: { file: paths.rest, ...rest } };
      };
      try {
        return await onEither(seal, signal);
      } finally {
        // 止める合図とコンテナの部分が切れるのが重なると、一時のコンテナが残る
        await sweep(facts.session_id);
      }
    },
    open: async ({ part, file, identity, facts, signal }) => {
      const file_key = await fileKeyOf(file, identity);
      const send = async (side: CarryJobs, carry_id: number, pass: CarryRestorePass): Promise<boolean> => {
        const write = async (data: Buffer, end: boolean): Promise<boolean> => (await orAbort(side.carry_restore_write({ carry_id, pass, data: data.toString("base64"), end }), signal)).over;
        for await (const chunk of createReadStream(file, { highWaterMark: SEND_BYTES }) as AsyncIterable<Buffer>) if (await write(chunk, false)) return true;
        return await write(Buffer.alloc(0), true);
      };
      const restore = async (side: CarryJobs, carry_id: number): Promise<CarryRestored> => {
        await orAbort(side.carry_restore_open({ carry_id, part, facts, file_key }), signal);
        if (!(await send(side, carry_id, "check"))) await send(side, carry_id, "restore");
        for (;;) {
          const read = await orAbort(side.carry_restore_read({ carry_id }), signal);
          if (read.state === "refused") throw new CarryRefused(read.reason, "コピーを戻せない");
          if (read.state === "restored") return read.restored;
        }
      };
      const recover = async (): Promise<void> => {
        const ended = commandOutcome.safeParse(await operate({ name: "session_exec", session_id: facts.session_id, command: "bash", args: ["-c", AWAIT_RESTORE_END], timeout_ms: SETTLE_MS }).catch(() => null)).data;
        if (ended === undefined || "error" in ended || ended.code !== 0) throw new CarryRefused("failed", "前の戻す処理が終わらない");
      };
      return await onEither(restore, signal, recover);
    },
    sweep,
  };
}
