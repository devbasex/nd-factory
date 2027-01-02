import { STOPPED_CONTAINER_STATES } from "@nd-factory/contracts/rows/local";
import { MAX_ITEMS } from "@nd-factory/contracts/values";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import type { ApiReply } from "../../offline/api-transport.ts";
import { localGeneration } from "../../offline/authz-generation.ts";
import type { ChangeMarks } from "../shared/change-marks.ts";
import { onStaleReads } from "../shared/stale-reads.ts";
import { SESSION_CONTAINER } from "./session-list.ts";

// 枠の一覧の 3 つの読み出し（PC・動いている会話・セッションのコンテナ）を、変わった分だけ送る（docs/nd-factory/detail/web-reload.md の「変化の印での読み直し」）。
// 前に読めた行を持ち、変わった分だけを読んで重ね、一覧の全部を読んだときと同じ形の応答で返す。
// 読み出しの部品（useScreenRead）は、端末への写しと失効の確かめを今のまま行う

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type ContainerRow = ListRow<"session_containers.list">;
type Rows = { "machines.list": MachineRow; "local_sessions.list": SessionRow; "session_containers.list": ContainerRow };
type Op = keyof Rows;
type Item = Readonly<Record<string, unknown>>;
type Response = Extract<ApiReply, { kind: "response" }>;
type Held = { readonly reply: Response; readonly rows: readonly Rows[Op][]; readonly generation: number | null };

const OPS = ["machines.list", "local_sessions.list", "session_containers.list"] as const satisfies readonly Op[];
const WHOLE_ITEM: Readonly<Record<Op, Item>> = { "machines.list": {}, "local_sessions.list": { state: "active" }, "session_containers.list": {} };
const isOp = (name: string): name is Op => (OPS as readonly string[]).includes(name);

/** 読む分 1 つ。covers の当たる行を、読んだ行に替える */
type Part = { readonly key: string; readonly item: Item; readonly covers: (row: { readonly machine_id: string; readonly container_id?: string }) => boolean };
const machinePart = (op: Op, machineId: string): Part => ({ key: machineId, item: { ...WHOLE_ITEM[op], machine_id: machineId }, covers: (row) => row.machine_id === machineId });
const sessionPart = (machineId: string, containerId: string): Part => ({
  key: `${machineId}/${containerId}`,
  item: { state: "active", machine_id: machineId, container_id: containerId },
  covers: (row) => row.machine_id === machineId && row.container_id === containerId,
});

// 行を替える。一覧の並びを保つため、替わる行のあった所へ入れる
function replaced<T extends { readonly machine_id: string; readonly container_id?: string }>(rows: readonly T[], covers: Part["covers"], next: readonly T[]): readonly T[] {
  const at = rows.findIndex(covers);
  const rest = rows.filter((row) => !covers(row));
  const place = at < 0 ? rest.length : at;
  return [...rest.slice(0, place), ...next, ...rest.slice(place)];
}

const itemsOf = (reply: ApiReply, at: number): { items: readonly Rows[Op][]; next: string | null } | null => {
  const result = reply.kind === "response" && reply.result.ok ? (reply.result.results[at] as { ok: boolean; items?: Rows[Op][]; next_cursor?: string | null } | undefined) : undefined;
  return result?.ok === true && Array.isArray(result.items) ? { items: result.items, next: result.next_cursor ?? null } : null;
};
const answerOf = (reply: Response, result: unknown): Response => ({ ...reply, result: { ok: true, results: [result] as never } });

export type ListParts = {
  /** 一覧の読み出しが使うクライアント */
  readonly client: RouteClient<"R2">;
  /** PC 1 台の、進んだ番号（change_marks.get の値の名前。会話は s#<コンテナ>）に当たるものを、次に読む。null はその PC のすべて */
  touch(machineId: string, names: readonly string[] | null): void;
  /** 一覧の全部を、次に読む */
  touchAll(): void;
  /** 今の間隔の回に、読むものがあるか */
  isDue(): boolean;
  /** 書いた後の読み直しを受ける。止める関数を返す */
  listen(): () => void;
};

export function createListParts(base: RouteClient<"R2">, marks: ChangeMarks, auth: Pick<ScreenIo["auth"], "current">): ListParts {
  const call = base.call as unknown as (op: Op, items: readonly Item[]) => Promise<ApiReply>;
  const held = new Map<Op, Held>();
  const wholes = new Set<Op>(OPS);
  const parts: Readonly<Record<Op, Map<string, Part>>> = { "machines.list": new Map(), "local_sessions.list": new Map(), "session_containers.list": new Map() };
  const store = localGeneration();
  // 会話の行を読んだときの、置き場ごとの動いているか
  let active: ReadonlyMap<string, boolean> | null = null;

  // 前に読めた行。アカウントか失効の世代が替わっていれば使わない
  const usable = (op: Op): Held | null => {
    const found = held.get(op);
    const owner = auth.current();
    if (found === undefined || owner === null || found.generation !== store.read()) return null;
    return found.reply.owner.userId === owner.userId && found.reply.owner.fingerprint === owner.fingerprint ? found : null;
  };
  const rowsOf = <O extends Op>(op: O): readonly Rows[O][] => (held.get(op)?.rows ?? []) as readonly Rows[O][];
  const answer = (op: Op, { reply, rows }: Held): Response => answerOf(reply, { ok: true, items: op === "local_sessions.list" ? placed(rows as readonly SessionRow[]) : rows, next_cursor: null });

  // 会話の行の置き場の状態は、PC の行から決まる。会話を読み直さなくても、PC の行と合わせる
  const placed = (rows: readonly SessionRow[]): readonly SessionRow[] => {
    const places = new Map(rowsOf("machines.list").flatMap(({ machine_id, places: found }) => found.map(({ container_id, state }) => [`${machine_id}/${container_id}`, state] as const)));
    return rows.map((row) => {
      const state = places.get(`${row.machine_id}/${row.container_id}`) ?? "unknown";
      return state === row.place_state ? row : { ...row, place_state: state };
    });
  };
  const activeNow = (): ReadonlyMap<string, boolean> =>
    new Map([
      ...rowsOf("machines.list").flatMap(({ machine_id, places }) => places.flatMap(({ container_id, state }) => (SESSION_CONTAINER.test(container_id) ? [] : [[`${machine_id}/${container_id}`, state === "running"] as const]))),
      ...rowsOf("session_containers.list").map(({ machine_id, session_id, state }) => [`${machine_id}/${session_id}`, !STOPPED_CONTAINER_STATES.includes(state)] as const),
    ]);

  async function readWhole(op: Op): Promise<ApiReply> {
    const generation = store.read();
    wholes.delete(op);
    parts[op].clear();
    const rows: Rows[Op][] = [];
    for (let cursor: string | null = null; ; ) {
      const reply = await call(op, [cursor === null ? WHOLE_ITEM[op] : { ...WHOLE_ITEM[op], cursor }]);
      const page = itemsOf(reply, 0);
      if (page === null || reply.kind !== "response") {
        wholes.add(op);
        return reply;
      }
      rows.push(...page.items);
      cursor = page.next;
      if (cursor !== null) continue;
      const next = { reply, rows, generation };
      held.set(op, next);
      return answer(op, next);
    }
  }

  async function readParts(op: Op, before: Held): Promise<ApiReply> {
    const asked = [...parts[op].values()];
    parts[op].clear();
    let current = before;
    for (let from = 0; from < asked.length; from += MAX_ITEMS) {
      const some = asked.slice(from, from + MAX_ITEMS);
      const reply = await call(op, some.map(({ item }) => item));
      const pages = some.map((_, at) => itemsOf(reply, at));
      const failedAt = pages.indexOf(null);
      if (failedAt >= 0 || reply.kind !== "response") {
        for (const part of asked) parts[op].set(part.key, part);
        return reply.kind === "response" && reply.result.ok ? answerOf(reply, reply.result.results[failedAt]) : reply;
      }
      current = { ...current, reply, rows: some.reduce((rows, { covers }, at) => replaced(rows, covers, pages[at]!.items), current.rows) };
      held.set(op, current);
    }
    return answer(op, current);
  }

  async function serve(op: Op): Promise<ApiReply> {
    if (!marks.isInterval()) {
      // 置き場が動き始めたか止まったら、番号 s#<コンテナ> より先に気づくことがあるので、その置き場の会話も読む
      if (op === "local_sessions.list") {
        await refresh("session_containers.list");
        const now = activeNow();
        for (const key of new Set([...(active ?? now).keys(), ...now.keys()])) {
          const [machineId = "", containerId = ""] = key.split("/");
          if (active !== null && active.get(key) !== now.get(key)) parts[op].set(key, sessionPart(machineId, containerId));
        }
        active = now;
      }
      return refresh(op);
    }
    wholes.add(op);
    return refresh(op);
  }
  function refresh(op: Op): Promise<ApiReply> {
    const found = usable(op);
    if (found === null || wholes.has(op)) return readWhole(op);
    return parts[op].size === 0 ? Promise.resolve(answer(op, found)) : readParts(op, found);
  }

  // 重ねる途中で次の読み出しが始まると古い行へ重ねるので、1 つずつ行う
  let chain: Promise<unknown> = Promise.resolve();
  const client = {
    call: (name: string, items: readonly Item[], options?: unknown) => {
      if (!isOp(name)) return (base.call as unknown as (n: string, i: readonly Item[], o?: unknown) => Promise<ApiReply>)(name, items, options);
      const next = chain.then(() => serve(name));
      chain = next.catch(() => {});
      return next;
    },
  } as unknown as RouteClient<"R2">;

  const touch: ListParts["touch"] = (machineId, names) => {
    for (const name of names ?? ["machines", "containers", "status"]) {
      if (name === "machines") wholes.add("machines.list");
      else if (name === "containers") parts["session_containers.list"].set(machineId, machinePart("session_containers.list", machineId));
      else if (name === "status") parts["local_sessions.list"].set(machineId, machinePart("local_sessions.list", machineId));
      else {
        const part = sessionPart(machineId, name.slice(CONVERSATION.length));
        parts["local_sessions.list"].set(part.key, part);
      }
    }
  };
  const touchAll = () => OPS.forEach((op) => wholes.add(op));
  return {
    client,
    touch,
    touchAll,
    isDue() {
      const machines = rowsOf("machines.list");
      if (marks.isInterval() || machines.length === 0) touchAll();
      else for (const { machine_id } of machines) if (marks.isInterval(machine_id)) touch(machine_id, null);
      return wholes.size > 0 || OPS.some((op) => parts[op].size > 0);
    },
    listen() {
      const stops = OPS.map((op) => onStaleReads([op], () => wholes.add(op)));
      return () => stops.forEach((stop) => stop());
    },
  };
}

/** PC の印の、会話の番号の名前の頭 */
export const CONVERSATION = "s#";
