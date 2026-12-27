import { createContext } from "react";

/** サイドバーの検索の名前の欄を開く口。take は、開いた後にその欄がフォーカスを受けてよいかを 1 度だけ返す */
export type FileSearchEntry = { open: () => void; take: () => boolean };
/** エディターの Ctrl P と検索・コマンドが使う。サイドバーを出さない幅では null */
export const FileSearchContext = createContext<FileSearchEntry | null>(null);
