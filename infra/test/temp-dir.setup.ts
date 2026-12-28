import { afterAll } from "vitest";
import { workerTmpdir } from "./temp-dir.ts";

// infra のテストのファイルごとに読まれる（vitest.config.ts の setupFiles）。作った一時ファイルをファイルの終わりに消す
afterAll(workerTmpdir());
