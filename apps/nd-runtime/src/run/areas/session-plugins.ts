import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";

/** 本人が入れたプラグインと Skill を、動いているセッションに置き、置いたものと置けなかったものを報告する（docs/nd-factory/plugins.md の「1 つを置くまで」）。報告は、一時停止の間も載せる */
export function createArea({ base: { status }, sessions: { manager } }: RunContext): RunArea {
  // サーバーが最後に受けた、置けなかったものの一覧（JSON）。変わったときだけ、次の間隔を待たずに知らせる
  let sentUnplaced = "[]";
  return {
    unreported: () => manager.placedPlugins().length > 0 || JSON.stringify(manager.unplacedPlugins()) !== sentUnplaced,
    heartbeat: () => {
      const placed = manager.placedPlugins();
      const unplaced = manager.unplacedPlugins();
      return { ...(placed.length === 0 ? {} : { placed_plugins: placed }), ...(unplaced.length === 0 ? {} : { unplaced_plugins: unplaced }) };
    },
    reported: ({ placed_plugins, unplaced_plugins }) => {
      manager.placedPluginsSent(placed_plugins ?? []);
      sentUnplaced = JSON.stringify(unplaced_plugins ?? []);
    },
    // フィーチャートグルの値は、先に並ぶ領域（run.ts）がこの応答のものに替えている。値の無い応答は、トグルを知らない前の API のものなので、何も変えない
    heard: (response, heard) => {
      if (!status.paused && response.feature_flags !== undefined) void manager.placeSessionPlugins(response.session_plugins, heard);
    },
  };
}
