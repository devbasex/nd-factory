import type { Clock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { holdingSwitch } from "../ui/draft.ts";
import type { AllowedDomains } from "../ui/external-link.ts";
import type { RouteClient } from "./operations.ts";

// 許可されたドメイン（#770）の一覧を読み、確認のダイアログからの登録を送る。ログインの間に 1 度だけ置く Ready が呼ぶ

// 1 ページの上限。1 人が登録できる数もこれと同じなので、1 回で全件を読める
const ALL = 100;

/** 登録できなかったドメインと、その理由の文言 */
type NotAllowed = { domain: string; reason: MessageKey };

export type AllowedDomainsState = { value: AllowedDomains; failed: NotAllowed | null; dismiss: () => void };

const NONE: readonly string[] = [];

export function useAllowedDomains(client: RouteClient<"R2">, skip: boolean, online: boolean, clock: Clock): AllowedDomainsState {
  const [domains, setDomains] = useState(NONE);
  const [failed, setFailed] = useState<NotAllowed | null>(null);
  const [asked, setAsked] = useState(0);
  const reload = useCallback(() => setAsked((n) => n + 1), []);
  useEffect(() => {
    // 読み直す間と読めないときは、前の一覧を残さずに確かめる。消したドメインを開き続けないため
    setDomains(NONE);
    if (skip || !online) return;
    let live = true;
    const read = async () => {
      const reply = await client.call("allowed_domains.list", [{ limit: ALL }]);
      const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
      if (live && first?.ok === true) setDomains(first.items.map((row) => row.domain));
    };
    // 読めなければ、どのリンクも確かめるままにする
    read().catch(() => {});
    return () => {
      live = false;
    };
  }, [client, skip, online, asked]);

  const allow = useCallback(
    (domain: string) => {
      const refuse = (reason: string) => setFailed({ domain, reason: reasonKey(reason) });
      setFailed(null);
      void holdingSwitch(() => client.call("allowed_domains.create", [{ domain, idempotency_key: newIdempotencyKey(clock) }])).then(
        (reply) => {
          if (reply.kind !== "response") return refuse("network_error");
          if (!reply.result.ok) return refuse("unavailable");
          const first = reply.result.results[0];
          if (first?.ok === true) setDomains((before) => [...before, first.item.domain]);
          else refuse(first?.reason ?? "unavailable");
        },
        () => refuse("network_error"),
      );
    },
    [client, clock],
  );
  const value = useMemo(() => ({ domains, allow, reload }), [domains, allow, reload]);
  return { value, failed, dismiss: useCallback(() => setFailed(null), []) };
}
