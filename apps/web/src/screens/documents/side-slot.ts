import { createContext } from "react";

/** 枠の左の列のうち、文書の一覧を描く要素。枠を描く前は null。一覧を読むのはページなので、枠は置き場だけを渡す */
export const DocumentSideContext = createContext<HTMLElement | null>(null);
