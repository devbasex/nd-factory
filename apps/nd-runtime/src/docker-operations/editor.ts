import type { StreamOpened, StreamRead, TerminalOpened } from "@nd-factory/contracts/runtime-channel/editor";
import { DockerEndpointError } from "../docker-engine.ts";
import { type AreaOperations, refuse, SESSION_USER } from "./area.ts";
import { ownSessionId } from "./sessions.ts";

// エディターの範囲の、Docker の決めた操作。セッションのコンテナの中で打ったコマンドとシェルの入出力を、番号で読み書きする

const NOT_OPEN = "開いている実行ではありません";
export const TOO_MANY = "開いたままの実行が多すぎます";

export const OPERATIONS: AreaOperations<"editor"> = {
  session_stream_open: async (deps, { session_id, command, args, cwd }): Promise<StreamOpened> => {
    const id = await ownSessionId(deps, session_id);
    const opened = await deps.streams.open(["exec", "--interactive", ...(cwd === undefined ? [] : ["--workdir", cwd]), "--user", SESSION_USER, id, command, ...args]);
    return { stream_id: opened ?? refuse(TOO_MANY) };
  },
  session_stream_write: async ({ streams }, { stream_id, data, end }) => {
    if (!(await streams.write(stream_id, Buffer.from(data, "base64"), end))) refuse(NOT_OPEN);
  },
  session_stream_read: async ({ streams }, { stream_id }): Promise<StreamRead> => {
    const chunk = (await streams.read(stream_id)) ?? refuse(NOT_OPEN);
    return { ...chunk, data: chunk.data?.toString("base64") ?? null };
  },
  session_terminal_open: async (deps, { session_id, folder, cols, rows }): Promise<TerminalOpened> => {
    const id = await ownSessionId(deps, session_id);
    try {
      return { stream_id: (await deps.streams.openTerminal(() => deps.openShell(deps.docker, id, folder, { cols, rows }))) ?? refuse(TOO_MANY) };
    } catch (error) {
      if (error instanceof DockerEndpointError) return { error: "endpoint" };
      throw error;
    }
  },
  session_terminal_resize: async ({ streams }, { stream_id, cols, rows }) => {
    if (!(await streams.resize(stream_id, { cols, rows }))) refuse(NOT_OPEN);
  },
  session_stream_close: async ({ streams }, { stream_id }) => await streams.close(stream_id),
};
