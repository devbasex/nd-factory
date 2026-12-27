import type { StreamOpened, StreamRead } from "@nd-factory/contracts/runtime-channel/editor";
import { type AreaOperations, refuse, SESSION_USER } from "./area.ts";
import { ownSessionId } from "./sessions.ts";

// エディターの範囲の、Docker の決めた操作。セッションのコンテナの中で打ったコマンドの標準入出力を、番号で読み書きする

const NOT_OPEN = "開いている実行ではありません";

export const OPERATIONS: AreaOperations<"editor"> = {
  session_stream_open: async (deps, { session_id, command, args, cwd }): Promise<StreamOpened> => {
    const id = await ownSessionId(deps, session_id);
    const opened = await deps.streams.open(["exec", "--interactive", ...(cwd === undefined ? [] : ["--workdir", cwd]), "--user", SESSION_USER, id, command, ...args]);
    return { stream_id: opened ?? refuse("開いたままの実行が多すぎます") };
  },
  session_stream_write: async ({ streams }, { stream_id, data, end }) => {
    if (!(await streams.write(stream_id, Buffer.from(data, "base64"), end))) refuse(NOT_OPEN);
  },
  session_stream_read: async ({ streams }, { stream_id }): Promise<StreamRead> => {
    const chunk = await streams.read(stream_id);
    return chunk === undefined ? refuse(NOT_OPEN) : { data: chunk?.toString("base64") ?? null };
  },
  session_stream_close: async ({ streams }, { stream_id }) => streams.close(stream_id),
};
