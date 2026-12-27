import { useSyncExternalStore } from "react";
import type { Connectivity } from "../offline/connectivity.ts";

export function useOnline(connectivity: Connectivity): boolean {
  return useSyncExternalStore(
    (listener) => connectivity.subscribe(listener),
    () => connectivity.online(),
  );
}
