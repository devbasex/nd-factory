import { type MouseEvent, useContext } from "react";
import { Link, type LinkProps } from "react-router";
import { DocumentListContext } from "./document-url.ts";

/** 文書の一覧を開くリンク。サイドバーを出す幅では、URL も履歴も変えずにサイドバーで開く。新しいタブなどで開くときは、リンクのまま */
export function DocumentListLink({ to, ...props }: Omit<LinkProps, "to"> & { to: string }) {
  const openList = useContext(DocumentListContext);
  const onClick = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (openList?.(to) === true) event.preventDefault();
  };
  return <Link {...props} to={to} onClick={onClick} />;
}
