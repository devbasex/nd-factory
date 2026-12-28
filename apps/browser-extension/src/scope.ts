import type { ScopeQuestion } from "./scope-window.ts";
import { localize } from "./text.ts";

// 「すべてのサイト」を許す窓。出すものは background から受け、答えだけを返す
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!;
localize();

const port = chrome.runtime.connect({ name: "scope" });
// 拡張機能が止まると、答えても届かない
port.onDisconnect.addListener(() => window.close());

port.onMessage.addListener(({ page }: ScopeQuestion) => {
  element("page").textContent = page;
  for (const id of ["allow", "refuse"]) {
    const button = element<HTMLButtonElement>(id);
    button.disabled = false;
    button.addEventListener("click", () => port.postMessage(id === "allow"));
  }
});
