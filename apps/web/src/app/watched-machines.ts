import { createContext } from "react";
import type { WatchedMachines } from "../screens/shared/machine-messages.tsx";

// 会話を開いた PC。ページを移っても、その PC のシステムメッセージを出したままにする
export const WatchedContext = createContext<WatchedMachines>(new Map());
