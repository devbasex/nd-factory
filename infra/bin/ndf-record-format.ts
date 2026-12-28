import { fileURLToPath } from "node:url";
import { takeNdfRecordFormat } from "../lib/ndf-record-format.ts";

// npm run build:web が、nd ランタイムを束ねた後に打つ
takeNdfRecordFormat(fileURLToPath(new URL("../../apps/nd-runtime/dist/nd-runtime.mjs", import.meta.url)));
