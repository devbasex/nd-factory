import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { useContext, useEffect, useRef, useState } from "react";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { keepStatus, readKeptStatus } from "./status-copies.ts";
import { type CpuHigh, cpuHighAfter } from "./status-judgement.ts";
import type { StatusMachineId } from "./status-link.ts";
import { StatusSourceContext } from "./status-source.ts";
import type { StatusView } from "./status-timing.ts";
import { type StatusWatch, watchMachineStatus } from "./status-watch.ts";

// 所有PC 1 台分の、最後に受け取った値。測定を頼み、受けた値を端末に残す

type MachineValue = {
  /** 最後に受け取った値。無ければ null */
  readonly status: MachineStatus | null;
  readonly cpuHigh: CpuHigh;
  /** 値を待っているか。偽で値も無ければ、取得していない */
  readonly isLoading: boolean;
  /** 中継を開けなかった理由のコード。開けたか、まだ頼んでいないか、理由が分からなければ null */
  readonly refused: string | null;
};

/** 直近の頼みの結果。asking は、まだ答えを受けていない */
type Asked = { readonly kind: "asking" } | { readonly kind: "answered" } | { readonly kind: "refused"; readonly reason: string | null };
const ASKING: Asked = { kind: "asking" };

/** connected は、フロントと所有PC の両方がつながっているか。偽の間は頼まず、つながったら頼み直す */
export function useMachineValue(machineId: StatusMachineId, connected: boolean, view: StatusView): MachineValue {
  const source = useContext(StatusSourceContext);
  const client = source?.client ?? null;
  const device = source?.device ?? null;
  const [got, setGot] = useState<{ status: MachineStatus | null; cpuHigh: CpuHigh }>({ status: null, cpuHigh: null });
  const [asked, setAsked] = useState<Asked>(ASKING);
  const [readFrom, setReadFrom] = useState<typeof device>(null);
  const latest = useRef(device);
  const watch = useRef<StatusWatch | null>(null);

  useEffect(() => {
    latest.current = device;
    if (device === null) return;
    const done = (kept: MachineStatus | null) => {
      // 読む間に届いた値を、前の値で上書きしない
      setGot((now) => (now.status === null ? { ...now, status: kept } : now));
      setReadFrom(device);
    };
    return untilCleanup(readKeptStatus(device, machineId), done, () => done(null));
  }, [device, machineId]);

  useEffect(() => {
    if (client === null || !connected) return;
    setAsked(ASKING);
    const started = watchMachineStatus({
      client,
      machineId,
      onStatus(status) {
        setGot((before) => ({ status, cpuHigh: cpuHighAfter(before.cpuHigh, status) }));
        setAsked({ kind: "answered" });
        // 残せなくても表示は続ける。次に受けた値でまた残す
        if (latest.current !== null) void keepStatus(latest.current, machineId, status).catch(() => {});
      },
      onRefused: (reason) => setAsked({ kind: "refused", reason }),
    });
    watch.current = started;
    return () => {
      watch.current = null;
      started.stop();
    };
  }, [client, machineId, connected]);

  // 頼み方を作り直した後にも、今の状態を知らせる
  useEffect(() => watch.current?.setView(view), [client, machineId, connected, view]);

  const isReading = device !== null && readFrom !== device;
  return { ...got, isLoading: isReading || (connected && asked.kind === "asking"), refused: connected && asked.kind === "refused" ? asked.reason : null };
}
