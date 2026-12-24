import { shortSessionId } from "@nd-factory/contracts/rows/local";
import { type ReactNode, useEffect, useState } from "react";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { ListRow, OpNamed, RouteReply } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { TimeText } from "../../ui/time-text.tsx";

// 「新しいセッション」のダイアログの「前のセッションから続ける」（docs/nd-factory/detail/local-conversation.md の「前のセッションから続ける」）。
// 選んだリポジトリの引継ぎ文書の写しを読み、1 つを選ばせる。本文は読まない。既定は選ばない

type HandoffRow = ListRow<"session_handoffs.list">;
type MachineRow = ListRow<"machines.list">;
type HandoffsClient = { call<N extends "session_handoffs.list">(name: N, items: readonly [ItemOf<OpNamed<N>>]): Promise<RouteReply<N>> };
type ContinueFrom = { session_id: string; name: string };

/** 始めると止まる、前のセッションの状態（準備の途中か動いている） */
const ACTIVE = new Set<HandoffRow["session_state"]>(["preparing", "resuming", "running"]);

const keyOf = (row: Pick<HandoffRow, "session_id" | "name">): string => `${row.session_id}/${row.name}`;

/** 前のセッションの呼び名。短いセッション ID があればそれを、無ければセッションの名前か文書の名前を使う */
const handoffLabel = (row: Pick<HandoffRow, "short_id" | "session_name" | "name">): string => (row.short_id === null ? (row.session_name ?? row.name) : shortSessionId(row.short_id));

/** 読んだ一覧を、最後に書いた時刻（無ければ届いた時刻）の新しい順に並べる */
const sortHandoffs = (rows: readonly HandoffRow[]): HandoffRow[] => [...rows].sort((a, b) => Date.parse(b.written_at ?? b.received_at) - Date.parse(a.written_at ?? a.received_at));

type Choice = {
  /** 送る continue_from。選んでいなければ省く */
  readonly values: { continue_from?: ContinueFrom };
  readonly part: ReactNode;
};

/**
 * 選んだプロジェクトとリポジトリの引継ぎ文書を読み、選ぶ欄を作る。1 つも無いか読めなければ、欄を出さない（ふつうに始められる）。
 * machine は始めるマシンで、引継ぎ文書を扱えなければ選べなくする。machines は前のセッションのマシンがつながっているかを見るのに使う
 */
export function useHandoffChoice(client: HandoffsClient, projectId: string | undefined, repository: string, online: boolean, machine: MachineRow | undefined, machines: readonly MachineRow[]): Choice {
  const key = projectId === undefined || repository === "" || !online ? "" : `${projectId} ${repository}`;
  const [read, setRead] = useState<{ key: string; rows: readonly HandoffRow[] }>({ key: "", rows: [] });
  const [chosen, setChosen] = useState<string | null>(null);
  useEffect(() => {
    if (key === "") return;
    let alive = true;
    setChosen(null);
    const [project_id = "", repo = ""] = key.split(" ");
    void client
      .call("session_handoffs.list", [{ project_id, repository: repo } as ItemOf<OpNamed<"session_handoffs.list">>])
      .catch(() => null)
      .then((reply) => {
        const first = reply?.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
        if (alive) setRead({ key, rows: first?.ok === true ? sortHandoffs(first.items ?? []) : [] });
      });
    return () => {
      alive = false;
    };
  }, [client, key]);
  const rows = read.key === key ? read.rows : [];
  // handoff は、この項目ができる前に端末へ置いた写しには無い
  const usable = machine?.handoff === true;
  const picked = usable ? (rows.find((r) => keyOf(r) === chosen) ?? null) : null;
  return {
    values: picked === null ? {} : { continue_from: { session_id: picked.session_id, name: picked.name } },
    part: rows.length === 0 ? null : <HandoffChoices rows={rows} picked={picked} usable={usable} machines={machines} onChoose={setChosen} />,
  };
}

type ChoicesProps = { rows: readonly HandoffRow[]; picked: HandoffRow | null; usable: boolean; machines: readonly MachineRow[]; onChoose: (key: string | null) => void };

function HandoffChoices({ rows, picked, usable, machines, onChoose }: ChoicesProps) {
  const { t } = useI18n();
  const machineOf = (id: string) => machines.find((m) => m.machine_id === id);
  const stops = picked !== null && ACTIVE.has(picked.session_state);
  const away = picked !== null && machineOf(picked.machine_id)?.state !== "online";
  return (
    <fieldset className="nd-field" data-part="handoffs" disabled={!usable}>
      <legend>{t("local.start.handoff.title")}</legend>
      <label>
        <input type="radio" name="handoff" checked={picked === null} onChange={() => onChoose(null)} />
        {t("local.start.handoff.none")}
      </label>
      {rows.map((row) => (
        <label key={keyOf(row)} data-handoff={row.name}>
          <input type="radio" name="handoff" checked={picked !== null && keyOf(picked) === keyOf(row)} onChange={() => onChoose(keyOf(row))} />
          {`${row.session_name === null ? "" : `${row.session_name} `}${handoffLabel(row)} ・ ${row.purpose ?? row.name} ・ ${machineOf(row.machine_id)?.name ?? ""} ・ `}
          <TimeText iso={row.written_at ?? row.received_at} mode="relative" />
        </label>
      ))}
      {usable ? null : (
        <p className="nd-note" data-part="handoff-outdated">
          {t("local.start.handoff.outdated")}
        </p>
      )}
      {stops ? (
        <p className="nd-note" role="status" data-part="handoff-stops" data-away={away ? "true" : "false"}>
          {t(away ? "local.start.handoff.stopsLater" : "local.start.handoff.stops", { label: handoffLabel(picked) })}
        </p>
      ) : null}
    </fieldset>
  );
}
