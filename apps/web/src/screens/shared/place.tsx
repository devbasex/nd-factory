import { createContext, useContext } from "react";
import { Link, type LinkProps, type Location, useLocation } from "react-router";

/** 中身が読む場所（パスと後ろの値） */
export type Place = Pick<Location, "pathname" | "search" | "state" | "key">;

/**
 * パネルの配置（1024 px 以上。docs/nd-factory/detail/panel-layout.md の「進捗と問い合わせのパネル」）で、そのパネルの中身が読む場所。
 * URL はフォーカスのあるパネルだけを指すので、ほかのパネルの中身は、自分の場所をここから読む。1 つずつ出す幅では null で、URL をそのまま読む
 */
export const PlaceContext = createContext<Place | null>(null);

/** 今の中身の場所。パネルの中ではそのパネルの場所、ほかでは URL */
export function usePlace(): Place {
  const routed = useLocation();
  return useContext(PlaceContext) ?? routed;
}

/** 今の中身のパスのまま、後ろの値だけを替えるリンク。URL がほかのパネルを指している間も、自分のパスで開く */
export function SearchLink({ search, ...props }: Omit<LinkProps, "to"> & { search: string }) {
  return <Link {...props} to={{ pathname: usePlace().pathname, search }} />;
}
