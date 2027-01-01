import type { SessionJobParams } from "@nd-factory/contracts/runtime-channel";
import type { PlacedFile } from "@nd-factory/contracts/runtime-channel/session-containers";
import type { SessionManager } from "../session-containers.ts";
import { sessionFeaturesText } from "../session-features.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { ContainerFiles } from "./container-files.ts";

// 動いているコンテナに置く、共有文書の置き場と短いセッション ID の一覧と、フィーチャートグルの値。前に置いたものから変わったときだけ置く

type Sessions = Parameters<SessionManager["placeSessionNumbers"]>[1];

/** 動いているコンテナに置く、1 つのファイル。前に置いた中身から変わったときだけ置き、空の文字列なら消す。置けなければ `problem` を記録に残し、次に試し直す */
function createPlacedText({ patrolFailed }: SessionHost, { placeFile }: ContainerFiles, file: PlacedFile, problem: string) {
  const placed = new Map<string, string>();
  const place = async (sessionId: string, text: string): Promise<void> => {
    placed.set(sessionId, text);
    const done = await placeFile(sessionId, file, text);
    if (done?.code === 0) return;
    // 待つ間に新しい中身を置き始めていれば、その結果に任せる
    if (placed.get(sessionId) === text) placed.delete(sessionId);
    await patrolFailed(sessionId, problem, done);
  };
  return {
    keep: (sessions: Sessions, textOf: (sessionId: string) => string): void => {
      for (const { session_id, state } of sessions) {
        if (state === "paused") continue;
        const text = textOf(session_id);
        if (state !== "running") placed.delete(session_id);
        else if (placed.get(session_id) !== text) void place(session_id, text);
      }
    },
    forget: (sessionId: string): void => void placed.delete(sessionId),
  };
}

/** コンテナに置く一覧 */
export function createPlacedLists(deps: ManagerDeps, host: SessionHost, files: ContainerFiles) {
  const { patrolFailed } = host;
  /** コンテナに置いた共有文書の置き場（JSON）。置かないと決めて消したら空の文字列 */
  const documentPlaces = new Map<string, string>();
  const numberLists = createPlacedText(host, files, "numbers", "session_numbers_not_placed");
  const features = createPlacedText(host, files, "features", "session_features_not_placed");

  // ---- 共有文書の置き場 ----

  const placeDocument = async (sessionId: string, place: SessionJobParams<"place_documents">["place"], text: string): Promise<void> => {
    documentPlaces.set(sessionId, text);
    const code = await deps.jobs.place_documents({ session_id: sessionId, place });
    if (code === 0) return;
    // 待つ間に新しい置き場を置き始めていれば、その結果に任せる
    if (documentPlaces.get(sessionId) === text) documentPlaces.delete(sessionId);
    await patrolFailed(sessionId, "session_documents_not_placed", { code });
  };

  const placeDocuments: SessionManager["placeDocuments"] = (places, sessions) => {
    for (const { session_id, state } of sessions) {
      if (state === "paused") continue;
      const place = places.find((p) => p.session_id === session_id)?.place;
      const text = place === undefined ? "" : JSON.stringify(place);
      if (state !== "running") documentPlaces.delete(session_id);
      else if (documentPlaces.get(session_id) !== text) void placeDocument(session_id, place ?? null, text);
    }
  };

  const placeSessionNumbers: SessionManager["placeSessionNumbers"] = (lists, sessions) => {
    numberLists.keep(sessions, (sessionId) => {
      const numbers = lists.find((l) => l.session_id === sessionId)?.numbers;
      return numbers === undefined ? "" : JSON.stringify(numbers);
    });
  };

  const placeSessionFeatures: SessionManager["placeSessionFeatures"] = (sessions) => features.keep(sessions, () => sessionFeaturesText(deps.usesSettingsSkill?.() === true));

  /** 置いたことを忘れ、次に呼ばれたときに置き直す */
  const forget = (sessionId: string): void => {
    documentPlaces.delete(sessionId);
    numberLists.forget(sessionId);
    features.forget(sessionId);
  };

  return { placeDocuments, placeSessionNumbers, placeSessionFeatures, forget };
}
