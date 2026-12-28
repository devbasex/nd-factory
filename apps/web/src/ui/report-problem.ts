import { createContext } from "react";

/** 「問題を伝える」のダイアログを開く。使えないとき（トグルが Off・サインインの前）は null で、入口を出さない */
export const ReportProblemContext = createContext<(() => void) | null>(null);
