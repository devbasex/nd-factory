import { createContext, createElement, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { isAllowedUrl } from "@nd-factory/contracts/allowed-domain";
import { ExternalLinkDialog, openExternal } from "./external-link-dialog.tsx";

// 外部のリンクを押したときの開き方。許可されたドメイン（#770）なら確認せずに、ほかは確認のダイアログを挟んで、新しいタブで開く

export type AllowedDomains = {
  // 読めた一覧。読み終わるまでと読めないときは空で、どのリンクも確かめる
  domains: readonly string[];
  // 押したドメインを登録する。登録する口が無ければ null で、確認のダイアログにチェックを出さない
  allow: ((domain: string) => void) | null;
  // 設定のページで変えた後に読み直す
  reload: () => void;
};

export const AllowedDomainsContext = createContext<AllowedDomains>({ domains: [], allow: null, reload: () => {} });

export type ExternalLink = {
  // 押した操作の中で呼ぶ。待つとポップアップの止めに掛かるので、読めている一覧だけで決める。描き直しても同じ関数を返す
  follow: (href: string) => void;
  dialog: ReactNode;
};

export function useExternalLink(): ExternalLink {
  const { domains, allow } = useContext(AllowedDomainsContext);
  const [confirming, setConfirming] = useState<string | null>(null);
  const latest = useRef(domains);
  useEffect(() => {
    latest.current = domains;
  }, [domains]);
  const follow = useMemo(() => (href: string) => (isAllowedUrl(href, latest.current) ? openExternal(href) : setConfirming(href)), []);
  return { follow, dialog: confirming === null ? null : createElement(ExternalLinkDialog, { href: confirming, onAllow: allow, onClose: () => setConfirming(null) }) };
}
