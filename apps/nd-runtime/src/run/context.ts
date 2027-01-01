import type { CollectorContext } from "../collect.ts";
import type { FeatureFlagHolder } from "../feature-flags.ts";
import type { RefusalNotices } from "../refusal-notices.ts";
import type { RuntimeContainer } from "../runtime-container.ts";
import type { Approvals } from "./approvals.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import type { Inputs } from "./inputs.ts";
import type { Link } from "./link.ts";
import type { Notices } from "./notices.ts";
import type { Queues } from "./queues.ts";
import type { Readings } from "./readings.ts";
import type { Sessions } from "./sessions.ts";
import type { Stops } from "./stops.ts";
import type { Storage } from "./storage.ts";

/** run/areas/ の領域が使えるもの */
export type RunContext = {
  readonly base: RunBase;
  readonly link: Link;
  readonly collector: CollectorContext;
  readonly runtimeContainer: RuntimeContainer;
  /** 予備タンクを確かめてあり、通常のコンテナを起こしてよいか */
  readonly containersAllowed: () => boolean;
  readonly readings: Readings;
  readonly dev: DevWatch;
  readonly sessions: Sessions;
  readonly notices: Notices;
  readonly approvals: Approvals;
  readonly inputs: Inputs;
  readonly queues: Queues;
  readonly stops: Stops;
  readonly storage: Storage;
  /** マシンの持ち主に効くフィーチャートグル。トグルで絞る機能を足すときに isOn で引く（#1750） */
  readonly featureFlags: FeatureFlagHolder;
  /** 断られた・減らされたことを、出した側の会話へ 1 回だけ知らせる */
  readonly tellRefusal: RefusalNotices["tell"];
};
