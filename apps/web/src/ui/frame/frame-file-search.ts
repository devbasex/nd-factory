import { useRef, useState } from "react";
import type { FileSearchEntry } from "../../screens/frame/file-search.ts";
import { type PanelDock, showSideKind } from "../../screens/frame/panel-dock.ts";
import type { FrameSideProps } from "./frame-side.tsx";

/** サイドバーの検索の名前の欄を開く口。開くたびに作り直し、出したままの検索の部品にも、フォーカスの求めを届ける */
export function useFileSearch(dock: PanelDock | null, sidePane: FrameSideProps["sidePane"]): FileSearchEntry {
  const showSearch = useRef(() => {});
  showSearch.current = () => showSideKind(dock, sidePane, "search");
  const [fileSearch, setFileSearch] = useState<FileSearchEntry>(() => {
    const entryOf = (asked: boolean): FileSearchEntry => {
      let isAsked = asked;
      return {
        open() {
          showSearch.current();
          setFileSearch(entryOf(true));
        },
        take() {
          const taken = isAsked;
          isAsked = false;
          return taken;
        },
      };
    };
    return entryOf(false);
  });
  return fileSearch;
}
