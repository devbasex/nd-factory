import { useState } from "react";
import { useI18n } from "../i18n/context.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";

// 端末のデータを使えないときの、開き直しと帯（web-data.md の「操作の 3 つの扱い」の「端末のデータを使えないとき」）。
// 開いている途中と、ほかのタブがサインインのロックを持つ間は、帯を出さずに開き終えるのを待つ。それ以外で開けなければ、
// 間を空けて自分で開き直し、直らなければ帯で理由と次の操作を 1 つ示す

/** 端末のデータを使えない理由。owner は保存した持ち主・ログインの行が今のセッションと合わない */
export type DeviceProblem = "owner" | "other";

/** 端末のデータを開けなかった。理由を持つ */
export class DeviceUnavailable extends Error {
  readonly problem: DeviceProblem;
  constructor(problem: DeviceProblem) {
    super("端末のデータを使えない");
    this.name = "DeviceUnavailable";
    this.problem = problem;
  }
}

const problemOf = (error: unknown): DeviceProblem => (error instanceof DeviceUnavailable ? error.problem : "other");

/** 開けなかった後に開き直すまでの間。使い切っても開けなければ帯を出し、最後の間で開き直し続ける @internal */
export const REOPEN_DELAYS_MS = [2_000, 10_000, 30_000] as const;

// 帯で次の操作を示す理由。ほかの理由は示せる操作が無いので、帯を出さずに開き直し続ける
const SHOWN: ReadonlySet<DeviceProblem> = new Set(["owner"]);

type Timers = Pick<Window, "setTimeout" | "clearTimeout">;

export type KeepOpeningDeps<V> = {
  open: () => Promise<V>;
  opened: (view: V) => void;
  // 開けなかった。shown は帯に出す理由で、開き直しを使い切る前と、帯で示す操作の無い理由は null
  failed: (shown: DeviceProblem | null) => void;
  timers: Timers;
};

/** 開けるまで間を空けて開き直す。止める関数を返す */
export function keepOpening<V>(d: KeepOpeningDeps<V>): () => void {
  let stopped = false;
  let timer: ReturnType<Timers["setTimeout"]> | undefined;
  const attempt = (failures: number) => {
    d.open().then(
      (view) => {
        if (!stopped) d.opened(view);
      },
      (error: unknown) => {
        if (stopped) return;
        const problem = problemOf(error);
        const used = failures >= REOPEN_DELAYS_MS.length;
        d.failed(used && SHOWN.has(problem) ? problem : null);
        const wait = REOPEN_DELAYS_MS[Math.min(failures, REOPEN_DELAYS_MS.length - 1)]!;
        timer = d.timers.setTimeout(() => attempt(failures + 1), wait);
      },
    );
  };
  attempt(0);
  return () => {
    stopped = true;
    if (timer !== undefined) d.timers.clearTimeout(timer);
  };
}

/** サインインし直す入口。消える送っていない操作を読み、サインアウトから始める */
export type ResignIn = { discardable: () => Promise<string[]>; begin: (discards: string[]) => void };

/**
 * 端末のデータを使えない理由と、次の操作を 1 つ示す帯。理由が無ければ出さない。
 * サインインし直すのは、送っていない操作が無ければすぐ始め、あれば消えて戻せないので確認する（fewer-actions.md の「確認の一覧」32）
 */
export function DeviceProblemBanner({ problem, resignIn }: { problem: DeviceProblem | null; resignIn: ResignIn | null }) {
  const { t } = useI18n();
  const [discards, setDiscards] = useState<string[] | null>(null);
  if (problem !== "owner") return null;
  const open = () => {
    if (resignIn === null) return;
    void resignIn.discardable().then((found) => (found.length === 0 ? resignIn.begin([]) : setDiscards(found)), () => resignIn.begin([]));
  };
  return (
    <div className="nd-banner" role="status" data-part="device-problem">
      <span>{t("device.owner.banner")}</span>
      {resignIn === null ? null : <Button onClick={open}>{t("device.owner.action")}</Button>}
      <ConfirmDialog
        reason="lost"
        open={discards !== null}
        title={t("device.owner.action")}
        body={t("device.owner.discards", { count: discards?.length ?? 0 })}
        confirmLabel={t("device.owner.action")}
        onConfirm={() => {
          if (discards !== null) resignIn?.begin(discards);
          setDiscards(null);
        }}
        onClose={() => setDiscards(null)}
      />
    </div>
  );
}
