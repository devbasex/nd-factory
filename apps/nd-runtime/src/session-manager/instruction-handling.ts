import type { Mask } from "../session-secrets.ts";
import type { InstructionDeps, SessionOperations } from "./host.ts";
import type { InstructionQueue } from "./queue.ts";
import type { ProjectImages } from "./project-images.ts";
import type { ContainerFiles } from "./container-files.ts";
import { createContainerTools } from "./container-tools.ts";
import { createCollectorSetup } from "./collector.ts";
import { createSidecarMemory, createSidecars } from "./sidecar.ts";
import type { ValuePlacement } from "./value-placement.ts";
import { createMaterials } from "./materials.ts";
import { createConsultations } from "./consultations.ts";
import { createMissionPlacer } from "./missions.ts";
import { createContainers } from "./container.ts";
import { createPauses } from "./pause.ts";
import { createStops } from "./stop.ts";
import { createRemoval } from "./remove.ts";
import { createPreparation } from "./preparation.ts";
import { createStart } from "./start.ts";
import type { InstructionPart } from "./entrusted.ts";
import { createInstructions } from "./instructions.ts";

// 指示の処理の組み立て（docs/nd-factory/detail/session-container-operations.md の「指示の処理と本体の持ち物の境目」）。
// `docker` を直に打たず、本体の状態ディレクトリにもシークレットの値にも触れない。触れるものは KeptParts で外から受ける

/** 指示の処理が使うもののうち、`docker` を直に打つ見回り・本体の状態ディレクトリ・シークレットの値・ハートビートで届いた設定を持つ部品 */
export type KeptParts = {
  /** 渡した値を伏せる。渡した値が分からなければ、そのまま返す */
  readonly masked: (sessionId: string, text: string) => string;
  /** 渡した値を伏せる関数。渡した値が分からなければ null */
  readonly maskOf: (sessionId: string) => Promise<Mask | null>;
  /** 本人が入れたプラグインを、会話の前に置く。待ちすぎずに返す */
  readonly placeForStart: (sessionId: string) => Promise<void>;
  /** 最後に届いたプロジェクトの設定の写しを、リポジトリを取得する前に置く */
  readonly placeReceivedProject: (sessionId: string) => Promise<void>;
  /** コンテナに置いた一覧を忘れ、次に届いたときに置き直す */
  readonly forgetPlaced: (sessionId: string) => void;
  /** 動いているコンテナの hook を今の版にする */
  readonly refreshHook: (sessionId: string) => Promise<void>;
};

/** イメージの用意と選び方。裏の用意と同じ組み立てを 2 回しないよう、どちらで処理しても本体が行う */
export type InstructionImages = { readonly ensureImage: () => Promise<unknown>; readonly projectImageOf: ProjectImages["projectImageOf"] };

/** 指示の処理が、本体の見回りと一緒に使う部品 */
type SharedParts = { readonly images: InstructionImages; readonly operations: SessionOperations; readonly queue: InstructionQueue; readonly files: ContainerFiles; readonly values: ValuePlacement };

/** 指示の処理を組み立てる。本体の見回りも使う部品を、一緒に返す。`part` は、本体がコンテナの部分に任せるときの相手 */
export function createInstructionHandling(deps: InstructionDeps, { operations, queue, files, values, images }: SharedParts, kept: KeptParts, part?: InstructionPart) {
  const collectorSetup = createCollectorSetup(deps, operations);
  const sidecarMemory = createSidecarMemory(operations);

  const pauses = createPauses(operations);
  const stops = createStops(deps, operations, queue, files, pauses);
  const start = createStart(deps, {
    operations, queue, images, files, values, kept,
    preparation: createPreparation(deps, operations, files, createContainerTools(deps, operations, files), collectorSetup),
    containers: createContainers(deps, operations, stops),
    materials: createMaterials(deps, operations),
    missions: createMissionPlacer(deps, files, values),
    sidecars: createSidecars(deps, operations, sidecarMemory, kept),
  });
  const removal = createRemoval(deps, operations, images, stops, pauses);
  const consultations = createConsultations(operations, images);
  const instructions = createInstructions(deps, operations, queue, files, kept, { start, stops, pauses, removal, consultations }, part);

  return { instructions, interrupt: stops.interrupt, collectorSetup, sidecarMemory };
}
