import { SWEEP_EVERY_MS } from "../collect.ts";
import { addRange, addWrittenWhilePaused, type LogProbe, type RangeKey, rangeKeyOf, sameLog, sentUpTo, settleRange } from "../pause-ranges.ts";
import type { PausedRange, TranscriptRecord } from "../state.ts";
import { isPaused, type PauseRecord, readPauseLog, updatePauseLog } from "../status.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import type { Readings } from "./readings.ts";

// 一時停止の読み直しと、止めていた間の会話ログを送らない範囲への変換

export type Pauses = ReturnType<typeof createPauses>;

/**
 * 変換した置き場を、再開の記録（targets の止めた時刻のもの）に足す。すべての置き場（allPlaces）を終えた記録は消す。
 * ロックの中で読み直した並びのうち、変換したその記録だけを変え、ほかはそのまま残す
 */
function markConverted(records: readonly PauseRecord[], targets: ReadonlySet<number>, ready: readonly string[], allPlaces: readonly string[] | null): PauseRecord[] {
  return records.flatMap((r) => {
    if (!targets.has(r.paused_at) || r.resumed_at === undefined) return [r];
    const converted = [...new Set([...r.converted, ...ready])];
    return allPlaces !== null && allPlaces.every((place) => converted.includes(place)) ? [] : [{ ...r, converted }];
  });
}

export function createPauses({ dir, initial, keep, log, logger, now, persist, status }: RunBase, readings: Readings, dev: DevWatch) {
  const { allConvs } = readings;
  let pausedRanges: PausedRange[] = [...(initial.paused_ranges ?? [])];
  /** 再開の時刻を持ち、まだ送らない範囲へ変換し終えていない一時停止の記録 */
  let pendingResumes: PauseRecord[] = [];
  /** 会話ログの無くなった送らない範囲を最後に片付けた時刻（メモリ。起動の後の最初の回と、その後は 1 日に 1 回） */
  let lastRangePruneAtMs: number | null = null;
  const rangesPruneDue = (): boolean => lastRangePruneAtMs === null || now() - lastRangePruneAtMs >= SWEEP_EVERY_MS;
  keep(() => ({ paused_ranges: pausedRanges }));

  /** その置き場に、送らない範囲へ変換し終えていない再開の記録が残るか（残る間は、その置き場のチャンクと status を送らない） */
  const blockedPlace = (containerId: string): boolean => pendingResumes.some((r) => !r.converted.includes(containerId));

  /** 同じ会話ログ（置き場とファイル名の組）の記録。まだ記録に入れていない仮の記録（開発コンテナの写しの照合の間）も含める */
  const recordsOf = (key: RangeKey): TranscriptRecord[] =>
    [...new Set([...readings.records, ...allConvs().map((conv) => conv.record)])].filter((r) => sameLog(rangeKeyOf(r.container_id, r.path), key));

  /** 大きさを見る要のある会話ログか（再開の記録をまだ変換していない置き場・終わりの決まっていない範囲・後片付けの回の範囲） */
  const needsProbe = (key: RangeKey): boolean =>
    blockedPlace(key.container_id) || pausedRanges.some((range) => sameLog(range, key) && (range.end === null || rangesPruneDue()));

  /** 範囲の会話ログのパスごとの今の大きさ。この回に見ていないものがあれば null（次の回に見る） */
  const probeLog = (key: RangeKey & { paths?: string[] | undefined }): Map<string, LogProbe> | null => {
    const probes = new Map<string, LogProbe>();
    for (const path of new Set([...recordsOf(key).map((r) => r.path), ...(key.paths ?? [])])) {
      const probe = readings.containerProbes.get(path);
      if (probe === undefined) return null;
      probes.set(path, probe);
    }
    return probes;
  };

  /** この回に collect で読めた置き場（会話のコンテナの ID）。読めなかった回は null */
  const readPlaces = (): string[] | null => (readings.collectorOk || dev.used() ? (readings.containerScan?.containers ?? []).map((c) => c.container_id) : null);

  /**
   * 終わりの決まっていない範囲の終わりを決め、後片付けの回には、会話ログの無くなった範囲を消す。collect で読めた回だけ扱う。
   * 終わりを決められない範囲は残し、その会話ログだけを、次に決められる回まで送らない
   */
  const settleRanges = async (): Promise<void> => {
    const read = readPlaces();
    if (pausedRanges.length === 0 || read === null) return;
    const places = new Set(read);
    const prune = rangesPruneDue();
    let next: PausedRange[] = [];
    for (const range of pausedRanges) {
      // コンテナのディレクトリごと片付いた。表示をやめた開発コンテナの範囲は、もう一度始めたときのために残す
      if (!places.has(range.container_id) && readings.collectorOk && !dev.relay.knows(range.container_id)) continue;
      next = settleRange(next, range, range.end === null || prune ? probeLog(range) : null, recordsOf);
    }
    if (prune) lastRangePruneAtMs = now();
    if (JSON.stringify(next) === JSON.stringify(pausedRanges)) return;
    pausedRanges = next;
    await persist();
  };

  /**
   * 変換を終えたと言える置き場の全体。収集コンテナを使ったことが無く（後片付けの時刻も会話ログの記録も無い）、今も無い（not_used）なら空。
   * ほかの読めなかった回は決められないので null にし、記録を残す（収集コンテナを消して作り直す間に記録を消すと、止めていた間の会話を後で送ってしまう）
   */
  const allPlacesOf = (containers: string[]): string[] | null => {
    const unused = readings.collectorState === "not_used" && readings.lastSweptAtMs === null && readings.records.every((r) => dev.relay.knows(r.container_id));
    return readings.collectorOk || unused ? containers : null;
  };

  /**
   * 再開の記録を、置き場ごとに送らない範囲（`paused_ranges`）へ変換する。チャンクの回の頭（読み直しと collect の後）に呼ぶ。
   * 再開より前に起動したセッションと、すでに終わったセッションの会話ログは、送信済みのオフセットから後ろを、終わりの決まっていない範囲として
   * `state.json` に書き終えてから、記録の `converted` に置き場を足す。範囲の終わりは `settleRanges` が今の大きさで決める。
   * 止めている間に始まって終わり、一度も見つけられなかった会話ログは、置き場の会話ログの一覧から、止めた後に書かれ再開の前からあるものを探し、
   * 今の大きさまでを送らない範囲にする。
   * すべてのコンテナを終えた記録は消す。この回に collect で読めた置き場だけを変換する
   */
  const convertPauses = async (): Promise<void> => {
    if (pendingResumes.length === 0) return;
    const containers = readPlaces() ?? [];
    const allPlaces = allPlacesOf(containers);
    const ready = containers.filter((place) => readings.containerChanged.has(place) && blockedPlace(place));
    // 変換する置き場が無くても、すべて終えていれば記録を消す
    if (ready.length === 0 && (allPlaces === null || allPlaces.some((place) => blockedPlace(place)))) return;
    const startedAt = new Map(allConvs().map((conv) => [conv.record, Date.parse(conv.notice.startedAt)]));
    /** 再開の後に起動したセッションの記録は、それだけでは送らない範囲を作らない（終わったセッションの起動の時刻は分からないので作る側に倒す） */
    const startedLater = (rec: TranscriptRecord): boolean => {
      const started = startedAt.get(rec);
      return started !== undefined && pendingResumes.every((r) => r.converted.includes(rec.container_id) || started >= (r.resumed_at ?? Number.POSITIVE_INFINITY));
    };
    const hit = [...new Set([...readings.records, ...startedAt.keys()])].filter((rec) => ready.includes(rec.container_id) && !startedLater(rec));
    for (const rec of hit) {
      const key = rangeKeyOf(rec.container_id, rec.path);
      pausedRanges = addRange(pausedRanges, { ...key, start: sentUpTo(recordsOf(key)), end: null });
    }
    for (const place of ready) {
      const pauses = pendingResumes.filter((r) => !r.converted.includes(place));
      pausedRanges = addWrittenWhilePaused(pausedRanges, place, readings.containerChanged.get(place) ?? [], pauses, recordsOf);
    }
    await persist();
    const targets = new Set(pendingResumes.map((r) => r.paused_at));
    try {
      const next = await updatePauseLog(dir, (records) => markConverted(records, targets, ready, allPlaces));
      pendingResumes = next.filter((r) => r.resumed_at !== undefined);
    } catch {
      // 記録が残るので、その置き場は送らないまま、次の回に続きを変換する
      log("pause_log_locked");
    }
  };

  /** 一時停止の印と記録を読み直す。止めたか再開したときは、その知らせを返す */
  const check = async (): Promise<"paused" | "resumed" | null> => {
    let records: PauseRecord[] | null;
    try {
      records = await readPauseLog(dir);
    } catch {
      log("pause_log_unreadable");
      records = null;
    }
    // 読めない記録は、止めている側に倒す（どの置き場も送らない）
    const nowPaused = records === null || (await isPaused(dir, records));
    pendingResumes = records === null ? [{ paused_at: 0, converted: [] }] : records.filter((r) => r.resumed_at !== undefined);
    const changed = nowPaused === status.paused ? null : nowPaused ? "paused" : "resumed";
    if (changed !== null) logger.info(changed);
    status.paused = nowPaused;
    return changed;
  };

  return {
    check,
    ranges: (): readonly PausedRange[] => pausedRanges,
    /** 再開の記録のうち最も早い、止めた時刻。無ければ undefined */
    changedSince: (): number | undefined => (pendingResumes.length === 0 ? undefined : Math.floor(Math.min(...pendingResumes.map((r) => r.paused_at)))),
    blockedPlace,
    needsProbe,
    convertPauses,
    settleRanges,
  };
}
