import type { SubPatrolReading, SubPatrolValue } from "@nd-factory/contracts/rows/local/sub-patrols";
import { isSameSubPatrol } from "@nd-factory/core/sub-patrols";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { type I18n, useI18n } from "../i18n/context.ts";
import { formatNumber, formatShortDateTime } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { PullLink, PullProblem } from "./ndf-settings-edit.tsx";
import { frequencyKey, isChanging, isPatrolKind, isWaiting, KIND_NAMES, type NextPatrol, nextPatrols, PATROL_KINDS, type PatrolDraft, type PatrolKind, patrolDraftOf, patrolOfDraft, seenPatrol, type SubPatrolChange, type SubPatrolRow, type SubPatrols, unknownWords, withKind, writablePatrol } from "./project-sub-patrols-view.ts";
import { type InstantSave, SaveField, SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { usePollWhile } from "./shared/poll.ts";
import { OfflineNote, ReasonStep } from "./shared/refusal-next-step.tsx";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";

// サブリポジトリの行に出す巡回（#2684。docs/nd-factory/project-settings.md の「サブの巡回」）。今の値・変更中の値・次の時期を読み、
// オーナーには「巡回しない」「メインと同じ」「選ぶ」の欄を出す。変えると、メインのリポジトリの設定を変える Pull Request を PC が作る

const PART = "patrol";
// PC が Pull Request にするのを待つ間の、読み直しの間隔
const WAIT_RELOAD_MS = 3_000;

type T = I18n["t"];
type Mode = SubPatrolValue["mode"];
const MODES: readonly Mode[] = ["none", "same_as_main", "chosen"];
const VALUE_KEYS: Readonly<Record<Exclude<SubPatrolReading["mode"], "chosen">, MessageKey>> = { unset: "screens.subPatrols.values.unset", none: "screens.subPatrols.values.none", same_as_main: "screens.subPatrols.values.same_as_main" };
const CHANGE_KEYS = { pending: "screens.subPatrols.changes.waiting", handed: "screens.subPatrols.changes.waiting", open: "screens.subPatrols.changes.open", merged: "screens.subPatrols.changes.merged", conflict: "screens.subPatrols.changes.conflict", failed: "screens.subPatrols.changes.failed", expired: "screens.subPatrols.changes.expired" } as const satisfies Record<SubPatrolChange["state"], MessageKey>;
// 量で決まる契機の、残りの言い方。リリースごとに始まるものは数を出さない
const LEFT_KEYS: Readonly<Record<string, MessageKey>> = { merged_pulls: "screens.subPatrols.left.merged_pulls", changed_lines: "screens.subPatrols.left.changed_lines", on_release: "screens.subPatrols.left.on_release" };

// NDF が足した知らない種類は、NDF の語のまま出す
const kindName = (t: T, kind: string): string => (isPatrolKind(kind) ? t(`screens.subPatrols.kinds.${kind}`) : kind);
const valueText = (t: T, value: SubPatrolReading): string => (value.mode === "chosen" ? value.kinds.map(({ kind }) => kindName(t, kind)).join(" ・ ") : t(VALUE_KEYS[value.mode]));

function nextText({ t, locale, timeZone }: I18n, { due, at, left }: NextPatrol, nowMs: number): string {
  if (due) return t("screens.subPatrols.soon");
  const amounts = left.map(({ trigger, count }) => t(LEFT_KEYS[trigger] ?? "screens.subPatrols.left.other", { count, n: formatNumber(count, locale) }));
  return [...(at === null ? [] : [formatShortDateTime(at, nowMs, { locale, timeZone })]), ...amounts].join(t("screens.subPatrols.or"));
}

type Read = { readonly kind: "loading" } | { readonly kind: "unread"; readonly retry: () => void } | { readonly kind: "read"; readonly patrols: SubPatrols };
type View = {
  /** 一覧の上に 1 回だけ出す、読めないこと・選べない理由。無ければ null */
  readonly note: ReactNode;
  readonly rowOf: (repository: string) => ReactNode;
};
type Props = {
  readonly projectId: string;
  /** メインのリポジトリの名前 */
  readonly main: string;
  readonly owner: boolean;
  readonly client: RouteClient<"R28">;
  readonly io: ScreenIo;
  readonly returnTo: string;
  /** 同じ項目のほかの保存を送っているか。送り始めたら、巡回の結果と「元に戻す」を消す */
  readonly savingOthers: boolean;
  /** 巡回を送る前に、同じ項目のほかの結果を消す */
  readonly onPress: () => void;
  readonly children: (view: View) => ReactNode;
};

/** 巡回の値を読み、リポジトリの一覧へ、一覧の上の知らせと、サブの行の下に出す中身を渡す。サブが無いか、項目を閉じている間は置かない */
export function SubPatrolsReader({ projectId, main, owner, client, io, returnTo, savingOthers, onPress, children }: Props) {
  const spec = useMemo(
    (): ReadSpec<"R28", SubPatrols | null> => ({
      reads: [{ op: "sub_patrols.get", item: { project_id: projectId } }],
      projectId,
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["sub_patrols.get"] ?? null) as SubPatrols | null,
    }),
    [projectId, returnTo],
  );
  const reading = useScreenRead(spec, client, io);
  const { reload } = reading;
  const patrols = reading.kind === "rows" ? reading.value : null;
  useVisibleReload(reload, io);
  usePollWhile(reload, patrols?.repositories.some(({ change }) => isWaiting(change)) === true && io.online(), WAIT_RELOAD_MS, io);
  const find = (repository: string) => patrols?.repositories.find((one) => one.repository.toLowerCase() === repository.toLowerCase());
  const save = useInstantSave<SubPatrolReading, "R28">(client, io, {
    returnTo,
    routeProjectId: projectId,
    read: reading,
    stateOf: (repository) => {
      const row = find(repository);
      return row === undefined ? undefined : seenPatrol(row);
    },
    // 値は版を持たない。書くときに、見ていた値を NDF が照らす
    versionOf: () => null,
    confirmed: (_item, after) => after,
  });
  const [opened, setOpened] = useState<string | null>(null);
  useEffect(() => {
    if (savingOthers) save.clear();
  }, [savingOthers]);

  const read: Read = patrols !== null ? { kind: "read", patrols } : reading.kind === "loading" ? { kind: "loading" } : { kind: "unread", retry: reload };
  const change = (repository: string, value: SubPatrolValue, origin: HTMLElement | null) => {
    const row = find(repository);
    const before = row === undefined ? undefined : seenPatrol(row);
    onPress();
    save.press({
      target: repository,
      part: PART,
      next: () => value,
      call: (after, expected) => ({ op: "sub_patrols.update", values: { value: after, expected }, ids: { project_id: projectId, repository } }),
      landed: (now, after) => isSameSubPatrol(now, after),
      done: "settings.ndf.repo.created",
      // 書けない値（まだ選んでいない・NDF が足した知らない語）へは戻せない
      ...(before === undefined || writablePatrol(before) === null ? {} : { undo: { done: "screens.subPatrols.undone" as const } }),
      field: true,
      onSaved: () => {
        setOpened((now) => (now === repository ? null : now));
        origin?.focus();
      },
      ...(origin === null ? {} : { origin }),
    });
  };
  return children({
    note: <ReadNote read={read} main={main} owner={owner} />,
    rowOf: (repository) => (
      <PatrolRow
        key={repository}
        repository={repository}
        main={main}
        read={read}
        row={find(repository)}
        owner={owner}
        io={io}
        save={save}
        open={opened === repository}
        onToggle={() => setOpened(opened === repository ? null : repository)}
        onClose={() => setOpened(null)}
        onSave={(value, origin) => change(repository, value, origin)}
      />
    ),
  });
}

// どのサブにも同じ理由なので、一覧の上に 1 回だけ出す。メンバーは選べないので、値を出せないときだけ理由を出す
function ReadNote({ read, main, owner }: { read: Read; main: string; owner: boolean }) {
  const { t } = useI18n();
  if (read.kind === "loading") return null;
  if (read.kind === "unread") {
    return (
      <div role="alert" data-part="patrol-unread">
        <p className="nd-error">{t("screens.subPatrols.unread")}</p>
        <Button onClick={read.retry}>{t("common.retry")}</Button>
      </div>
    );
  }
  const { unavailable, repositories } = read.patrols;
  const received = repositories.some(({ value }) => value !== null);
  if (unavailable === null || (!owner && received)) return null;
  const key: MessageKey = !owner ? "screens.subPatrols.unavailable.member" : unavailable === "session_not_running" && received ? "screens.subPatrols.unavailable.lastReceived" : `screens.subPatrols.unavailable.${unavailable}`;
  return (
    <div role="status" data-part="patrol-unavailable" data-reason={unavailable}>
      <p className="nd-note">{t(key, { repository: main })}</p>
      {owner ? <ReasonStep reason={unavailable} /> : null}
    </div>
  );
}

type RowProps = {
  repository: string;
  main: string;
  read: Read;
  row: SubPatrolRow | undefined;
  owner: boolean;
  io: ScreenIo;
  save: InstantSave<SubPatrolReading>;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSave: (value: SubPatrolValue, origin: HTMLElement | null) => void;
};

function PatrolRow({ repository, main, read, row, owner, io, save, open, onToggle, onClose, onSave }: RowProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const toggle = useRef<HTMLDivElement>(null);
  const unavailable = read.kind === "read" ? read.patrols.unavailable : null;
  const seen = row === undefined ? undefined : seenPatrol(row);
  const changeable = owner && unavailable === null && seen !== undefined;
  const nowMs = io.clock.epochMs();
  const next = nextPatrols(row?.times ?? [], nowMs);
  const buttonOf = () => toggle.current?.querySelector<HTMLElement>("button") ?? null;
  const label = changeable || (owner && open) ? "screens.subPatrols.actions.change" : next.length > 0 ? "screens.subPatrols.actions.times" : null;
  const close = () => {
    onClose();
    buttonOf()?.focus();
  };
  return (
    <div className="nd-patrol" data-patrol={repository}>
      <div className="nd-patrol-line" ref={toggle}>
        <div className="nd-patrol-now">
          <p>
            {t("screens.subPatrols.label")}: <PatrolValue read={read} row={row} />
          </p>
          <NextLine row={row} next={next[0]} available={unavailable === null} nowMs={nowMs} />
          {row === undefined || row.change === null ? null : <ChangeLine now={row.value} change={row.change} main={main} onAgain={changeable && !save.saving(repository, PART) ? (value) => onSave(value, null) : null} online={io.online()} />}
        </div>
        {label === null ? null : (
          <Button aria-label={t(`${label}Of`, { repository })} aria-expanded={open} onClick={onToggle}>
            {t(label)}
          </Button>
        )}
      </div>
      {open ? (
        <div className="nd-patrol-panel" data-part="patrol-panel">
          {next.length === 0 ? null : (
            <div data-part="patrol-times">
              <strong>{t("screens.subPatrols.times")}</strong>
              <dl className="nd-patrol-times">
                {next.map((one) => (
                  <div key={one.kind}>
                    <dt>{kindName(t, one.kind)}</dt>
                    <dd>{nextText(i18n, one, nowMs)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {owner && seen !== undefined ? <PatrolFields from={seen} changeable={changeable} busy={save.saving(repository, PART)} online={io.online()} onSave={(value) => onSave(value, buttonOf())} onCancel={close} /> : null}
        </div>
      ) : null}
      <div data-save-part={PART}>
        <SaveResult save={save} target={repository} part={PART} online={io.online()} />
      </div>
    </div>
  );
}

// まだ選んでいないサブに「巡回しない」を書く Pull Request が出ているか。マージを待つだけなので、「巡回しない」を先に出す
const isSettingNone = (now: SubPatrolReading | null, change: SubPatrolChange | null): boolean => now?.mode === "unset" && change !== null && isChanging(change) && change.value.mode === "none";

// 今効いている値
function PatrolValue({ read, row }: { read: Read; row: SubPatrolRow | undefined }) {
  const { t } = useI18n();
  if (read.kind === "loading") return <span className="nd-note">{t("common.loading")}</span>;
  const now = row?.value ?? null;
  if (now !== null) return <strong data-part="patrol-value">{valueText(t, isSettingNone(now, row?.change ?? null) ? { mode: "none" } : now)}</strong>;
  // 前の NDF は、設定によらず前と同じ巡回を続ける
  const old = read.kind === "read" && read.patrols.unavailable === "sub_patrols_unsupported";
  return (
    <span className="nd-note" data-part="patrol-value">
      {t(old ? "screens.subPatrols.asBefore" : "screens.subPatrols.unknown")}
    </span>
  );
}

// いちばん早い次の時期。巡回する値なのに時期が無ければ、その訳を出す
function NextLine({ row, next, available, nowMs }: { row: SubPatrolRow | undefined; next: NextPatrol | undefined; available: boolean; nowMs: number }) {
  const i18n = useI18n();
  const { t } = i18n;
  const mode = row?.value?.mode;
  const text =
    next !== undefined
      ? t("screens.subPatrols.next", { kind: kindName(t, next.kind), when: nextText(i18n, next, nowMs) })
      : !available || mode === undefined || mode === "none"
        ? null
        : mode === "unset"
          ? isSettingNone(row?.value ?? null, row?.change ?? null) ? null : t("screens.subPatrols.unsetNote")
          : t(row?.times === null ? "screens.subPatrols.idle" : "screens.subPatrols.noTimes");
  return text === null ? null : (
    <p className="nd-note" data-part="patrol-next">
      {text}
    </p>
  );
}

// 変更中の値か、Pull Request にできなかったこと。マージするまで効かないので、今の値とは別の行に出す
function ChangeLine({ now, change, main, onAgain, online }: { now: SubPatrolReading | null; change: SubPatrolChange; main: string; onAgain: ((value: SubPatrolValue) => void) | null; online: boolean }) {
  const { t } = useI18n();
  const value = valueText(t, change.value);
  const link = <PullLink pull={{ number: change.number, repository: main }} />;
  if (isChanging(change)) {
    return (
      <>
        <p className="nd-note" data-part="patrol-changing">
          {isSettingNone(now, change) ? t("screens.subPatrols.changing") : t("screens.subPatrols.changingTo", { value })} ・ {t(CHANGE_KEYS[change.state])} {link}
        </p>
        {isWaiting(change) ? <OfflineNote /> : null}
      </>
    );
  }
  return (
    <div className="nd-error" data-part="patrol-failed">
      <p>
        {t(CHANGE_KEYS[change.state], { value })} {link}
      </p>
      {change.current === null ? null : <p>{t("screens.subPatrols.changes.current", { value: valueText(t, change.current) })}</p>}
      <PullProblem pull={{ problem: change.problem, text: "" }} />
      {/* ほかで先に変わった値は、見てから選び直す */}
      {onAgain === null || change.state === "conflict" ? null : (
        <Button needsConnection={!online} onClick={() => onAgain(change.value)}>
          {t("write.refused.again")}
        </Button>
      )}
    </div>
  );
}

type FieldsProps = { from: SubPatrolReading; changeable: boolean; busy: boolean; online: boolean; onSave: (value: SubPatrolValue) => void; onCancel: () => void };

// 巡回の選択と、「選ぶ」のときだけの種類と頻度の欄。「Pull Request を作成」で確定する
function PatrolFields({ from: now, changeable, busy, online, onSave, onCancel }: FieldsProps) {
  const { t } = useI18n();
  const id = useId();
  // 開いたときの値。開いている間に読み直しても、書きかけを替えない
  const [from] = useState(now);
  const [first] = useState(() => patrolDraftOf(from));
  const [draft, setDraft] = useState<PatrolDraft>(first);
  const [noKind, setNoKind] = useState(false);
  const [wrong, setWrong] = useState<ReadonlySet<string>>(new Set());
  const changed = JSON.stringify(draft) !== JSON.stringify(first);
  useUnsaved(changed);
  const lost = unknownWords(from);
  const edit = (next: PatrolDraft) => {
    setNoKind(false);
    setWrong(new Set());
    setDraft(next);
  };
  const submit = () => {
    const { mode } = draft;
    if (mode === null) return;
    const made = patrolOfDraft({ ...draft, mode }, from);
    if ("value" in made) onSave(made.value);
    else if (made.problem === "noKind") setNoKind(true);
    else setWrong(made.keys);
  };
  return (
    <SaveField label="settings.ndf.repo.create" ready={changed && changeable} busy={busy} online={online} onSave={submit} onCancel={onCancel}>
      <fieldset className="nd-choices">
        <legend>{t("screens.subPatrols.label")}</legend>
        {MODES.map((mode) => (
          <label key={mode}>
            <input type="radio" name={`${id}-mode`} value={mode} checked={draft.mode === mode} disabled={busy} onChange={() => edit({ ...draft, mode })} />
            <span>
              {t(`screens.subPatrols.modes.${mode}.label`)} <span className="nd-note">{t(`screens.subPatrols.modes.${mode}.note`)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {draft.mode !== "chosen" ? null : (
        <fieldset className="nd-choices" data-part="patrol-kinds">
          <legend>{t("screens.subPatrols.kindsTitle")}</legend>
          {KIND_NAMES.map((kind) => (
            <KindFields key={kind} kind={kind} draft={draft} wrong={wrong} disabled={busy} onChange={edit} />
          ))}
          <p className="nd-note">
            {t("screens.subPatrols.blankNote")}
            {draft.kinds.includes("debt") ? ` ${t("screens.subPatrols.zeroNote")}` : null}
          </p>
        </fieldset>
      )}
      {lost.length === 0 ? null : <p className="nd-note">{t("screens.subPatrols.lost", { words: lost.join(", ") })}</p>}
      {noKind ? (
        <p className="nd-error" role="alert" data-part="patrol-no-kind">
          {t("screens.subPatrols.noKind")}
        </p>
      ) : null}
      {wrong.size === 0 ? null : (
        <p className="nd-error" role="alert" data-part="patrol-wrong">
          {t("screens.subPatrols.wrong")}
        </p>
      )}
      <p className="nd-note">{t("screens.subPatrols.applyNote")}</p>
    </SaveField>
  );
}

// 巡回の種類 1 つと、選んでいるときだけの頻度の欄
function KindFields({ kind, draft, wrong, disabled, onChange }: { kind: PatrolKind; draft: PatrolDraft; wrong: ReadonlySet<string>; disabled: boolean; onChange: (next: PatrolDraft) => void }) {
  const { t } = useI18n();
  const chosen = draft.kinds.includes(kind);
  return (
    <div role="group" aria-label={kindName(t, kind)} data-kind={kind}>
      <label>
        <input type="checkbox" checked={chosen} disabled={disabled} onChange={() => onChange(withKind(draft, kind))} />
        <span>{kindName(t, kind)}</span>
      </label>
      {!chosen ? null : (
        <div className="nd-patrol-often">
          {PATROL_KINDS[kind].map(({ trigger, label, unit }) => {
            const key = frequencyKey(kind, trigger);
            return (
              <label key={key}>
                <span>{t(`screens.subPatrols.frequency.${label}`)}</span>
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  data-frequency={key}
                  placeholder={t("screens.subPatrols.frequency.default")}
                  value={draft.texts[key] ?? ""}
                  disabled={disabled}
                  aria-invalid={wrong.has(key)}
                  onChange={(event) => onChange({ ...draft, texts: { ...draft.texts, [key]: event.target.value } })}
                />
                <span>{t(`screens.subPatrols.units.${unit}`)}</span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
