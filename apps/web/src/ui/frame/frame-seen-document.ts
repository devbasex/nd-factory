import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { type DocumentUrl, documentUrlOf, KEEP_FOCUS, type OpenDocumentUrl, urlTextOf } from "../../screens/documents/document-url.ts";
import type { PanelDock } from "../../screens/frame/panel-dock.ts";

export type SeenDocument = {
  // 今の URL が文書のルートなら、その読み方。パネルの配置で描かない幅では null
  here: DocumentUrl | null;
  // 最後に見た文書。サイドバーの文書の一覧で、この行に印を付ける
  seen: OpenDocumentUrl | null;
  // 印の付いた文書を、同じタブのまま、一覧で選んだ版の URL に替える
  retarget: (to: string) => void;
  // 文書のタブを閉じた。最後に見た文書なら忘れる
  onClosed: (id: string) => void;
};

/** 1 つの文書を指す URL を読む。文書を決められない URL では null */
export function openUrlOf(to: string): OpenDocumentUrl | null {
  const url = documentUrlOf(to);
  return url === null || url.id === null ? null : { ...url, id: url.id };
}

/** 最後に見た文書を覚える。tabbed は、文書をパネルの配置のタブで開くか */
export function useSeenDocument(tabbed: boolean, dock: PanelDock): SeenDocument {
  const location = useLocation();
  const navigate = useNavigate();
  const here = tabbed ? documentUrlOf(urlTextOf(location)) : null;
  // key は、それを見た URL の履歴の値で、閉じた文書を同じ URL から覚え直さない
  const [seen, setSeen] = useState<{ key: string | null; url: OpenDocumentUrl | null }>({ key: null, url: null });
  const opened = here === null ? null : openUrlOf(here.to);
  if (opened !== null && seen.key !== location.key) setSeen({ key: location.key, url: opened });
  return {
    here,
    seen: seen.url,
    // URL がその文書を指していれば、URL の版も置き換える。フォーカスは一覧に残し、隠れている文書を前に出さない
    retarget(to) {
      const url = openUrlOf(to);
      if (url === null) return;
      if (opened?.id === url.id) return void navigate(to, { replace: true, state: KEEP_FOCUS });
      dock.retargetDocument(url.id, to);
    },
    onClosed: (id) => setSeen((before) => (before.url?.id === id ? { ...before, url: null } : before)),
  };
}
