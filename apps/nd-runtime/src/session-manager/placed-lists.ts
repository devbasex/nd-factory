import type { SessionJobParams } from "@nd-factory/contracts/runtime-channel";
import { exitCodeOf, type SessionManager } from "../session-containers.ts";
import type { ManagerDeps } from "./host.ts";
import type { ContainerFiles } from "./container-files.ts";

// 動いているコンテナに置く、共有文書の置き場と短いセッション ID の一覧。前に置いたものから変わったときだけ置く

/** コンテナに置く一覧 */
export function createPlacedLists(deps: ManagerDeps, { placeFile }: ContainerFiles) {
  const { signal } = deps;
  /** コンテナに置いた共有文書の置き場（JSON）。置かないと決めて消したら空の文字列 */
  const documentPlaces = new Map<string, string>();
  /** コンテナに置いた短いセッション ID の一覧（JSON）。置かないと決めて消したら空の文字列 */
  const numberLists = new Map<string, string>();

  // ---- 共有文書の置き場 ----

  const placeDocument = async (sessionId: string, place: SessionJobParams<"place_documents">["place"], text: string): Promise<void> => {
    documentPlaces.set(sessionId, text);
    const code = await deps.jobs.place_documents({ session_id: sessionId, place });
    if (code === 0) return;
    // 待つ間に新しい置き場を置き始めていれば、その結果に任せる
    if (documentPlaces.get(sessionId) === text) documentPlaces.delete(sessionId);
    if (signal?.aborted !== true) deps.onProblem("session_documents_not_placed", { session_id: sessionId, ...exitCodeOf({ code }) });
  };

  // ---- 短いセッション ID の一覧 ----

  const placeNumbers = async (sessionId: string, text: string): Promise<void> => {
    numberLists.set(sessionId, text);
    const done = await placeFile(sessionId, "numbers", text);
    if (done?.code === 0) return;
    // 待つ間に新しい一覧を置き始めていれば、その結果に任せる
    if (numberLists.get(sessionId) === text) numberLists.delete(sessionId);
    if (signal?.aborted !== true) deps.onProblem("session_numbers_not_placed", { session_id: sessionId, ...exitCodeOf(done) });
  };

  const placeDocuments: SessionManager["placeDocuments"] = (places, sessions) => {
    for (const { session_id, state } of sessions) {
      const place = places.find((p) => p.session_id === session_id)?.place;
      const text = place === undefined ? "" : JSON.stringify(place);
      if (state !== "running") documentPlaces.delete(session_id);
      else if (documentPlaces.get(session_id) !== text) void placeDocument(session_id, place ?? null, text);
    }
  };

  const placeSessionNumbers: SessionManager["placeSessionNumbers"] = (lists, sessions) => {
    for (const { session_id, state } of sessions) {
      const numbers = lists.find((l) => l.session_id === session_id)?.numbers;
      const text = numbers === undefined ? "" : JSON.stringify(numbers);
      if (state !== "running") numberLists.delete(session_id);
      else if (numberLists.get(session_id) !== text) void placeNumbers(session_id, text);
    }
  };

  /** 置いたことを忘れ、次に呼ばれたときに置き直す */
  const forget = (sessionId: string): void => {
    documentPlaces.delete(sessionId);
    numberLists.delete(sessionId);
  };

  return { placeDocuments, placeSessionNumbers, forget };
}
export type PlacedLists = ReturnType<typeof createPlacedLists>;
