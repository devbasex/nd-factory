import { evaluatedFlag, type EvaluatedFlag } from "@nd-factory/contracts/feature-flags";
import { createContext, useEffect, useState } from "react";
import { z } from "zod";
import { STATE_TARGET } from "./device-copies.ts";
import type { ScreenDevice } from "./device-view.ts";
import type { RouteClient } from "./operations.ts";

// 自分に効くフィーチャートグル（#1750。docs/nd-factory/detail/saas-admin.md の「評価する所」）。API が評価した名前と真偽だけを受け取る。
// 起動の時・フォーカスが戻ったとき・5 分ごとに読み、最後に読んだ値を端末に暗号化して置く。つながらないときは置いた値を使う（Value 3）

// 読み直す間隔
/** @internal */
export const FLAG_REFRESH_MS = 5 * 60 * 1000;

/** 名前ごとの真偽。読めていない名前は、定義の既定値によらず Off として扱う */
export type FeatureFlagValues = ReadonlyMap<string, boolean>;

const NONE: FeatureFlagValues = new Map();

/** フロントのページが引く、自分に効くフィーチャートグル。トグルで絞る機能が use で引く */
export const FeatureFlagsContext = createContext<FeatureFlagValues>(NONE);

const stored = z.object({ flags: z.array(evaluatedFlag) });

/**
 * @internal
 * 自分に効くフラグを読む。つながっていれば API から読み、端末に置く。つながらないか読めなければ、端末に置いた最後の値を返す。
 * どちらも無ければ null（呼び手は今の値を残す）
 */
export async function readFeatureFlags(client: RouteClient<"R2">, device: ScreenDevice | null, online: boolean): Promise<readonly EvaluatedFlag[] | null> {
  if (online) {
    const reply = await client.call("feature_flags.get", [{}]).catch(() => null);
    const first = reply?.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
    // 形の合わない応答は、読めなかったのと同じに扱う
    const read = first?.ok === true ? stored.safeParse(first.item).data : undefined;
    if (read !== undefined) {
      await device?.remember("feature-flags", { flags: read.flags });
      return read.flags;
    }
  }
  const kept = await device?.readSnapshot("feature-flags", STATE_TARGET);
  return kept?.kind === "value" ? (stored.safeParse(kept.value).data?.flags ?? null) : null;
}

/** 起動の時・フォーカスが戻ったとき・5 分ごとに読み直す。skip の間（サインインのページ）は読まない */
export function useFeatureFlags(client: RouteClient<"R2">, device: ScreenDevice | null, skip: boolean, online: boolean): FeatureFlagValues {
  const [values, setValues] = useState(NONE);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    const again = () => setAsked((n) => n + 1);
    const timer = window.setInterval(again, FLAG_REFRESH_MS);
    window.addEventListener("focus", again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", again);
    };
  }, []);
  useEffect(() => {
    if (skip) return;
    let live = true;
    readFeatureFlags(client, device, online).then(
      (flags) => {
        if (live && flags !== null) setValues(new Map(flags.map((f) => [f.name, f.on])));
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [client, device, skip, online, asked]);
  return values;
}
