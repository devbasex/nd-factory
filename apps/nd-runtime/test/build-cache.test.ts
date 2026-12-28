import { describe, expect, it } from "vitest";
import { dropOwnBuildCache } from "../src/build-cache.ts";
import type { CommandResult } from "../src/command.ts";

// 組み立てが PC の Docker に残したビルドキャッシュの片付け（session-images.md の「組み立てのビルドキャッシュを残さない」。#2042）

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const bad: CommandResult = { code: 1, stdout: "", stderr: "ERROR" };

type Build = { readonly own?: boolean; readonly from: string; readonly to?: string };
const at = (time: string): string => `2026-12-23T${time}.500000001Z`;

/** ビルドキャッシュの記録（ID と作った時刻）と、組み立ての履歴を持つ偽の Docker。出力の形は buildx v0.39.1 のもの */
function fakeBuildx(records: Readonly<Record<string, string>>, builds: readonly Build[], broken?: (args: readonly string[]) => boolean) {
  const left = new Map(Object.entries(records));
  const docker = async (args: readonly string[]): Promise<CommandResult> => {
    if (broken?.(args) === true) return bad;
    const command = args.slice(1, 3).join(" ");
    if (command.startsWith("du")) return ok(`${[...left].map(([id, time]) => `ID:           ${id}\nParents:\n - parent0of0${id}\nCreated at:   2026-12-23 ${time}.500000001 +0000 UTC\nMutable:      false\nSize:         1.2GB\nDescription:  mount / from exec /bin/sh -c echo\nType:         regular\n`).join("\n")}\nReclaimable:\t1.2GB\nTotal:\t\t1.2GB\n`);
    if (command === "history ls") return ok(builds.map((_, i) => `ref${i}\n`).join(""));
    if (command === "history inspect") {
      const build = builds[Number(args.at(-1)?.slice(3))]!;
      return ok(JSON.stringify({ StartedAt: at(build.from), ...(build.to === undefined ? {} : { CompletedAt: at(build.to) }), Labels: build.own === true ? [{ Name: "dev.nd-factory.session-image", Value: "1" }] : [{ Name: "app", Value: "acme" }] }));
    }
    const pattern = new RegExp(String(args.at(-1)).replace("id~=", ""));
    for (const id of left.keys()) if (pattern.test(id)) left.delete(id);
    return ok();
  };
  return { docker, left: () => [...left.keys()] };
}

describe("組み立てのビルドキャッシュの片付け（#2042）", () => {
  it("nd ランタイムの組み立ての間に作った記録だけを消し、前からある記録とほかの組み立ての記録は残す", async () => {
    const fake = fakeBuildx({ before: "09:00:00", mine1: "10:01:00", mine2: "10:09:00", users: "11:01:00" }, [
      { own: true, from: "10:00:00", to: "10:10:00" },
      { from: "11:00:00", to: "11:02:00" },
    ]);
    expect(await dropOwnBuildCache(fake.docker)).toBeNull();
    expect(fake.left()).toEqual(["before", "users"]);
  });

  it("利用者の組み立てと重なった間の記録は、どちらのものか分からないので残す", async () => {
    const fake = fakeBuildx({ mine: "10:01:00", either: "10:05:00", mine2: "10:09:00" }, [
      { own: true, from: "10:00:00", to: "10:10:00" },
      { from: "10:04:00", to: "10:06:00" },
    ]);
    expect(await dropOwnBuildCache(fake.docker)).toBeNull();
    expect(fake.left()).toEqual(["either"]);
  });

  it("利用者の組み立てがまだ動いていれば、始まってからの記録はすべて残す", async () => {
    const fake = fakeBuildx({ mine: "10:01:00", either: "10:05:00" }, [{ own: true, from: "10:00:00", to: "10:10:00" }, { from: "10:04:00" }]);
    expect(await dropOwnBuildCache(fake.docker)).toBeNull();
    expect(fake.left()).toEqual(["either"]);
  });

  it.each(["history ls", "history inspect"])("履歴を読めなければ（%s）、何も消さずに、失敗したコマンドの終了コードを返す", async (command) => {
    const fake = fakeBuildx({ mine: "10:01:00" }, [{ own: true, from: "10:00:00", to: "10:10:00" }], (args) => args.join(" ").includes(command));
    expect(await dropOwnBuildCache(fake.docker)).toEqual({ exit_code: 1 });
    expect(fake.left()).toEqual(["mine"]);
  });
});
