import type { ConnectionView } from "./connection.ts";
import { originPattern } from "./origin.ts";
import { localize, text } from "./text.ts";

// アイコンの窓。つないでいる間は「切断」を出す
localize();

const use = document.querySelector<HTMLButtonElement>("#use")!;
const state = document.querySelector<HTMLElement>("#state")!;
const connection = document.querySelector<HTMLElement>("#connection")!;

const port = chrome.runtime.connect({ name: "popup" });
port.onMessage.addListener((view: ConnectionView) => {
  connection.hidden = view === null;
  document.querySelector("#sites")!.textContent = view?.origins.join("\n") ?? "";
});
document.querySelector("#disconnect")!.addEventListener("click", () => port.postMessage("disconnect"));

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const pattern = originPattern(tab?.url);

function show(added: boolean): void {
  use.hidden = added;
  use.disabled = pattern === undefined;
  state.textContent = added ? text("added") : pattern === undefined ? text("unusable") : "";
}

show(pattern !== undefined && (await chrome.permissions.contains({ origins: [pattern] })));
use.addEventListener("click", async () => {
  if (pattern !== undefined) show(await chrome.permissions.request({ origins: [pattern] }));
});
