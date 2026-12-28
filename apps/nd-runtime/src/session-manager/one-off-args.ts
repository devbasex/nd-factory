import { RELAY_ROOT } from "../collect.ts";
import { AUTH_HOLD_ROLE, authMounts, LABEL, refuseUnsafeArgs, RELAY_VOLUME, SCRIPT, SessionFailure, type SessionManager, sessionNames, volume, WORK } from "../session-containers.ts";
import { type ManagerDeps, script, type SessionHost } from "./host.ts";
import type { SessionImages } from "./images.ts";

// 一時のコンテナを動かす `docker` の引数。NDF の認証・設定と、再開用のコピーに使う。打つのは呼び手

/** 一時のコンテナの引数 */
export function createOneOffArgs(deps: ManagerDeps, { run, must, launch, version, labels, inspect, inspectContainer, oneOff }: SessionHost, { ensureImage, presentImage }: SessionImages) {
  const { machineId } = deps;

  const mustBeReady = async (): Promise<void> => {
    if ((await version()) !== "ready") throw new SessionFailure("docker_unavailable", "");
  };

  const prepareLogin: SessionManager["prepareLogin"] = async (onImage) => {
    await mustBeReady();
    await ensureImage(onImage);
  };

  /** 認証の一時のコンテナの前に、イメージと認証ボリュームと中の置き場を用意する。`build` が偽で、イメージがまだ無ければ null */
  const prepareAuth = async (build: boolean): Promise<{ tag: string; auth: string } | null> => {
    await mustBeReady();
    if (!build && (await presentImage()) === null) return null;
    const tag = await ensureImage();
    const auth = sessionNames("", machineId).auth;
    if ((await inspect("volume", auth, "shared")) === null) await must("container_failed", ["volume", "create", ...labels("shared", "auth"), auth]);
    await script(await launch(oneOff(tag, ["--user", "0", "--network", "none", ...volume(auth, "/auth")], ["auth-init"])), "container_failed");
    return { tag, auth };
  };

  const authArgs: SessionManager["authArgs"] = async (command, build, name) => {
    const prepared = await prepareAuth(build);
    if (prepared === null) return null;
    const args = oneOff(prepared.tag, [...(name === undefined ? [] : ["--name", name, ...labels("shared", AUTH_HOLD_ROLE)]), "--interactive", "--cap-drop", "ALL", ...authMounts(prepared.auth)], command);
    refuseUnsafeArgs(args);
    return args;
  };

  const settingsArgs: SessionManager["settingsArgs"] = async () => {
    const tag = await presentImage().catch(() => null);
    if (tag === null) return null;
    return (command) => {
      const args = oneOff(tag, ["--interactive", "--cap-drop", "ALL", "--network", "none"], ["settings", command]);
      refuseUnsafeArgs(args);
      return args;
    };
  };

  const settingsPullArgs: SessionManager["settingsPullArgs"] = async () => {
    const prepared = await prepareAuth(false);
    if (prepared === null) return null;
    return (command) => {
      const args = oneOff(prepared.tag, ["--interactive", "--cap-drop", "ALL", ...authMounts(prepared.auth, ["gh"])], command);
      refuseUnsafeArgs(args);
      return args;
    };
  };

  const authHoldArgs: SessionManager["authHoldArgs"] = async (name, seconds) => {
    const prepared = await prepareAuth(true);
    if (prepared === null) throw new SessionFailure("container_failed", "");
    const args = oneOff(prepared.tag, ["--detach", "--name", name, ...labels("shared", AUTH_HOLD_ROLE), "--cap-drop", "ALL", ...authMounts(prepared.auth)], ["hold", String(seconds)]);
    refuseUnsafeArgs(args);
    return args;
  };

  const carryArgs: SessionManager["carryArgs"] = async (sessionId, seconds) => {
    const names = sessionNames(sessionId, machineId);
    const container = await inspectContainer(names.container, sessionId);
    if (container === null || container.running) return null;
    const relay = volume(RELAY_VOLUME, `${RELAY_ROOT}/${sessionId}`, `,volume-subpath=${sessionId},readonly`);
    const args = oneOff(container.image, ["--detach", "--name", names.carry, ...labels(sessionId, "carry"), "--cap-drop", "ALL", "--network", "none", ...volume(names.work, WORK, ",readonly"), ...relay], ["hold", String(seconds)]);
    refuseUnsafeArgs(args);
    return args;
  };

  const authExecArgs: SessionManager["authExecArgs"] = (name, command) => ["exec", "--interactive", name, ...SCRIPT, ...command];

  const authHolds: SessionManager["authHolds"] = async () => {
    const result = await run(["ps", "--all", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=${AUTH_HOLD_ROLE}`, "--format", "{{.Names}}"]).catch(() => null);
    if (result === null || result.code !== 0) return null;
    return result.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.trim()]));
  };

  return { prepareLogin, authArgs, settingsArgs, settingsPullArgs, authHoldArgs, carryArgs, authExecArgs, authHolds };
}
