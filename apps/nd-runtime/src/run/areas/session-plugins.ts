import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";

/** 本人が入れたプラグインと Skill を、動いているセッションに置き、置いたものと置けなかったものを報告する（docs/nd-factory/plugins.md の「1 つを置くまで」）。報告は、一時停止の間も載せる */
export function createArea({ base: { status }, sessions: { manager } }: RunContext): RunArea {
  const unplacedNow = (): Pick<HeartbeatRequest, "unplaced_plugins" | "unplaced_plugins_remaining"> => {
    const [plugins, remaining] = [manager.unplacedPlugins(), manager.unplacedPluginsRemaining()];
    return { ...(plugins.length === 0 ? {} : { unplaced_plugins: plugins }), ...(remaining.length === 0 ? {} : { unplaced_plugins_remaining: remaining }) };
  };
  // サーバーが最後に受けた、置けなかったものの一覧と残りの数（JSON）。変わったときだけ、次の間隔を待たずに知らせる
  let sentUnplaced = "{}";
  return {
    unreported: () => manager.placedPlugins().length > 0 || JSON.stringify(unplacedNow()) !== sentUnplaced,
    heartbeat: () => {
      const placed = manager.placedPlugins();
      return { ...(placed.length === 0 ? {} : { placed_plugins: placed }), ...unplacedNow() };
    },
    reported: ({ placed_plugins, unplaced_plugins, unplaced_plugins_remaining }) => {
      manager.placedPluginsSent(placed_plugins ?? []);
      sentUnplaced = JSON.stringify({ unplaced_plugins, unplaced_plugins_remaining });
    },
    // フィーチャートグルの値は、先に並ぶ領域（run.ts）がこの応答のものに替えている。値の無い応答は、トグルを知らない前の API のものなので、何も変えない
    heard: (response, heard) => {
      if (!status.paused && response.feature_flags !== undefined) void manager.placeSessionPlugins(response.session_plugins, heard);
    },
  };
}
