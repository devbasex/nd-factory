import { useContext } from "react";
import { Link, type LinkProps } from "react-router";
import { PanelDockContext } from "../frame/panel-dock.ts";
import { documentUrlOf } from "./document-url.ts";

/** 文書の一覧の行と検索の結果のリンク。パネルの配置で描く幅では、押すと文書がプレビューのタブで開き、ダブルクリックでそのタブを固定する */
export function DocumentRowLink({ to, ...props }: Omit<LinkProps, "to" | "onDoubleClick"> & { to: string }) {
  const dock = useContext(PanelDockContext);
  const onDoubleClick = () => {
    const id = documentUrlOf(to)?.id ?? null;
    if (id !== null) dock?.pinPanel(id);
  };
  return <Link {...props} to={to} onDoubleClick={onDoubleClick} />;
}
