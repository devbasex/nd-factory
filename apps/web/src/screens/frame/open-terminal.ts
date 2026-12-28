import { createContext } from "react";

/** 今見ている会話のセッションで、ターミナルのタブを開く操作（ui/frame/frame-terminals.tsx が作る）。開けない会話・幅と、トグルが Off の間は null で、入口を出さない */
export const OpenTerminalContext = createContext<(() => void) | null>(null);
