import { createTranscriptEngine, handleWorkerMessage, type WorkerRequest } from "./engine.ts";

// Web Worker の入口。行の解析と単位へのまとめは、フロントの側と同じ関数（engine.ts）をここで動かす。
// フロントの側が送る要求の順に答えるだけで、状態は engine が持つ

type WorkerScope = {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: unknown): void;
};

const scope = globalThis as unknown as WorkerScope;
const engine = createTranscriptEngine();

scope.onmessage = (event) => {
  const reply = handleWorkerMessage(engine, event.data);
  if (reply !== null) scope.postMessage(reply);
};
