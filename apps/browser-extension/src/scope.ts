import type { ScopeQuestion } from "./scope-window.ts";
import { localize, text } from "./text.ts";

// 範囲を許す窓。出すものは background から受け、答えだけを返す
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!;
localize();

const port = chrome.runtime.connect({ name: "scope" });
// 拡張機能が止まると、答えても届かない
port.onDisconnect.addListener(() => window.close());

const list = (id: string, origins: string[]) => element(id).replaceChildren(...origins.map((origin) => Object.assign(document.createElement("li"), { textContent: origin })));

port.onMessage.addListener(({ page, origins, locked, adding }: ScopeQuestion) => {
  element("page").textContent = page;
  list("origins", origins);
  list("locked", locked);
  element("locked-part").hidden = locked.length === 0;
  const answers = { allow: text(adding ? "allowAdd" : "allow"), refuse: text(adding ? "refuseAdd" : "refuse") };
  for (const [id, label] of Object.entries(answers)) {
    const button = element<HTMLButtonElement>(id);
    button.textContent = label;
    button.disabled = false;
    button.addEventListener("click", () => port.postMessage(id === "allow"));
  }
});
