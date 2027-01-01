// `nd-settings` が断るときの文の表（issues/3877/design.md の「断る文に必ず入れるもの」）。理由のコードは API か nd ランタイムが決め、文は nd ランタイムのコマンドが出す。
// reason は断った理由、next は次に打つものか開く場所。別の道の無い断りを作らないよう、どの行も両方を持つ

import type { SettingPlanRequest } from "./operations/machine/setting-proposals.ts";

export type SettingRefusal = { readonly reason: string; readonly next: string };

const SETTING_REFUSALS = {
  // ---- どの役でも、この口からはしないこと ----
  approval_human_only: {
    reason: "承認への回答は、nd-settings ではできません。承認を確定できるのは人だけです",
    next: "承認の依頼を、この会話かフロントで利用者に開いてもらってください。ワーカーの依頼への回答には nd-approvals を使います",
  },
  secret_value_unreadable: {
    reason: "シークレットの値は、nd-settings では読めません",
    next: "名前と値の有無は nd-settings show で読めます。このセッションに渡っているシークレットは、環境変数かファイルを使うコマンドをそのまま打てば使えます。渡っていなければ、登録の案（secret_entry）を nd-settings plan で出すか、利用者にフロントの「設定」の「シークレット」で、登録するかこのプロジェクトへ渡すよう頼んでください",
  },

  // ---- セッションの種類と対象 ----
  not_mission: {
    reason: "このコマンドは、ミッションのセッションだけで使えます",
    next: "開発のセッションで使えるのは、nd-settings plan の project_create・repository_add・session_create と、使えるようになっていれば nd-settings show だけです。ほかは、利用者にフロントの「設定」を案内するか、ミッションのセッションで頼むよう伝えてください",
  },
  not_in_development: {
    reason: "開発のセッションから出せる案は、project_create・repository_add・session_create だけです",
    next: "この変更は、利用者にフロントの「設定」を案内するか、ミッションのセッションで頼むよう伝えてください",
  },
  not_own_project: {
    reason: "このセッションのプロジェクトに関わらない案です。リポジトリを足せるのはこのセッションのプロジェクトだけで、セッションを始められるのは、このセッションのプロジェクトか、この会話の案で利用者が 1 日以内に作ったプロジェクトに登録したリポジトリだけです",
    next: "作るプロジェクトのセッションは、利用者が作成を確定した後に案を出し直してください。ほかのプロジェクトは、利用者にフロントで行うか、ミッションのセッションで頼むよう伝えてください",
  },
  role_read_only: {
    reason: "この会話からは、設定の案を出すことも、値を預けることもできません。できるのは、オーガナイザーとバトラーの会話だけです",
    next: "要る設定と理由を、ndf ask の質問で出してください。バトラーかオーガナイザーが先に受け取ります",
  },
  outside_project: {
    reason: "このセッションのプロジェクトの設定ではないので、ここからは案を出せません",
    next: "利用者に、フロントの「設定」のその項目の場所（アカウント・PC・チームなど）を案内してください",
  },
  not_in_mission: {
    reason: "この種類の案は、開発のセッションだけで出せます",
    next: "nd-settings --help の「API で直に変える設定」にあるものは直に変え、無いものは利用者にフロントの「設定」を案内してください",
  },
  change_not_in_mission: {
    reason: "nd-settings change と nd-settings revert は、開発のセッションだけで使えます。何も変えていません",
    next: "ミッションのセッションでは、nd-settings --help の「API で直に変える設定」のとおりに、API を直に呼んで変えてください。戻すときも、同じ API に前の値を渡してください",
  },
  starts_directly: { reason: "ミッションのセッションからのセッションの開始は、案にしません", next: "nd-settings --help の「API で直に変える設定」のとおりに、直に始めてください" },
  not_found: { reason: "対象が見つからないか、利用者が見られません", next: "ID を nd-settings show で読み直してください。ほかのプロジェクトのものなら、そのプロジェクトのセッションか、フロントの「設定」で行うよう伝えてください" },
  role_insufficient: {
    reason: "利用者がチームの持ち主ではないので、変えられません。シークレットを渡すには、元と渡し先の両方のチームの持ち主であることが要ります",
    next: "持ち主に頼むよう伝えてください",
  },
  state_mismatch: { reason: "確かめている間に、設定かこのセッションの案が変わりました", next: "nd-settings show で読み直してから、案を出し直してください" },
  feature_disabled: { reason: "この種類の案は、まだ使えません", next: "シークレットの登録なら、フロントの「設定 > アカウント > シークレット」を、ほかは利用者にフロントの「設定」を案内してください" },
  item_invalid: { reason: "変更の値がフロントの決まりに合いません（元と渡し先に、同じプロジェクトは指せません）", next: "nd-settings --help の書き方に合わせて直し、案を出し直してください" },

  revert_organizer_only: {
    reason: "確認なしで変えた設定を戻せるのは、オーガナイザーの会話だけです。何も変えていません",
    next: "戻したい設定と理由を、ndf ask の質問でオーガナイザーに頼んでください",
  },
  value_looks_secret: { reason: "名前か文書の場所に、秘密の値の形をした文字があります。何も変えていません", next: "シークレットの値を外して、打ち直してください。シークレットを登録したいなら、値を書かずに登録の案（secret_entry）を出してください" },

  // ---- PC とセッション ----
  team_not_enabled: { reason: "この PC は、そのプロジェクトのチームで使う設定になっていません", next: "フロントの「設定 > アカウント > PC」で、使うチームに加えるよう伝えてください" },
  machine_stopped: { reason: "この PC を止めています", next: "フロントで PC を再開してから、案を出し直してください" },
  containers_unavailable: { reason: "この PC は今、新しいセッションを始められません", next: "PC の状態をフロントで確かめるよう伝え、つながった後に案を出し直してください" },
  session_containers_full: { reason: "この PC のセッションが上限に達しています", next: "使わないセッションを削除するよう伝えてください" },
  sessions_not_stopped: { reason: "動いているセッションがあります", next: "先に止めるよう伝えてください" },

  // ---- リポジトリとプロジェクトとチーム ----
  repo_not_in_project: { reason: "そのプロジェクトに登録していないリポジトリです", next: "先に repository_add の案を出し、利用者が確定した後に出し直してください" },
  primary_repository_taken: { reason: "メインのリポジトリが、ほかのプロジェクトで使われています", next: "別のリポジトリをメインにして、案を出し直してください" },
  repository_not_allowed: { reason: "GitHub App で選ばれていないリポジトリです", next: "設定の「チーム > GitHub App 連携」で選ぶよう伝えてください" },
  repository_already_added: { reason: "同じリポジトリを 2 回書いているか、そのプロジェクトに登録済みです", next: "登録済みなら足さずに使い、2 回書いていれば 1 つにして案を出し直してください" },
  repository_is_work: { reason: "ndf-home のリポジトリは、プロジェクトに登録できません", next: "別のリポジトリにして、案を出し直してください" },
  repository_is_document_place: { reason: "共有文書の置き場のリポジトリは、プロジェクトに登録できません", next: "別のリポジトリにして、案を出し直してください" },
  repository_in_project: { reason: "プロジェクトに登録しているリポジトリです", next: "プロジェクトに登録していないリポジトリにして、案を出し直してください" },
  work_repository_exists: { reason: "ndf-home のリポジトリは、もう登録されています", next: "登録済みのものを使うか、work_repository_update の案で変えてください" },
  project_transfer_in_progress: { reason: "プロジェクトをほかのチームへ移している途中です", next: "移し終えるか取りやめてから、案を出し直すよう伝えてください" },
  team_solo: { reason: "1 人だけのチームには、招待もプロジェクトの移管もできません", next: "ほかのチームを選んで、案を出し直してください" },
  team_not_solo: { reason: "ndf-home のリポジトリは、1 人だけのチームにだけ登録できます", next: "1 人だけのチームの ID を nd-settings show で読み、案を出し直してください" },
  team_has_projects: { reason: "チームにプロジェクトが残っています", next: "先にアーカイブするか、ほかのチームへ移すよう伝えてください" },
  last_owner: { reason: "ほかに持ち主のいないチームがあります", next: "先にほかの人を持ち主にするか、チームを削除するよう伝えてください" },
  primary_repository: { reason: "メインのリポジトリは外せません", next: "サブのリポジトリを指しているかを nd-settings show で確かめ、案を出し直してください" },
  member_not_identified: { reason: "その表示名の人を、チームの中で 1 人に決められません", next: "表示名を利用者に確かめて出し直すか、フロントの「設定」のチームのメンバーで変えるよう伝えてください" },
  cloud_federation_unconfigured: { reason: "この nd-factory は、クラウドの連携を使わない設定です", next: "クラウドの認証情報は、利用者にフロントの「設定」の「シークレット」を案内してください" },

  // ---- 値を預ける（nd-settings hold）。文に、書かれた文字と値を入れない ----
  hold_args_invalid: {
    reason: "hold の引数が違います。値は預けていません。値を引数に書く形は無く、echo・printf で出す値も引数に残るので受けません。書かれた文字は、ここに出しません",
    next: "値を出すコマンドなら nd-settings hold --name <名前> -- <コマンド>、ファイルなら nd-settings hold --name <名前> --from <ファイル> と打ってください。名前は英大文字・数字・_ です。環境変数の値は printenv <変数の名前> で渡せます",
  },
  hold_not_in_mission: {
    reason: "値を預けられるのは、開発のセッションだけです。値は預けていません",
    next: "ミッションのセッションでは、nd-settings --help の「API で直に変える設定」の secrets/create で登録するか、利用者が値を入れる案（secret_entry）を出してください",
  },
  hold_disabled: {
    reason: "このセッションでは、値を預ける機能をまだ使えません。値は預けていません",
    next: "利用者に、フロントの「設定」の「シークレット」で登録するよう頼んでください",
  },
  hold_command_not_started: { reason: "hold に渡したコマンドを始められません。値は預けていません", next: "-- の後ろに、値ではなく、値を標準出力に出すコマンドを書いて打ち直してください" },
  hold_command_failed: { reason: "hold に渡したコマンドが失敗しました。値は預けていません。コマンドの出力は、値を含むかもしれないので出しません", next: "コマンドを直して打ち直してください" },
  hold_file_unreadable: { reason: "--from のファイルを読めません。値は預けていません", next: "ファイルの場所と、読む権限を確かめて打ち直してください" },
  hold_value_empty: { reason: "値が空です。値は預けていません", next: "コマンドが値を標準出力に出すか、ファイルに中身があるかを確かめて打ち直してください" },
  hold_value_too_large: { reason: "値が、預けられる上限（32,768 バイト）を超えています。値は預けていません", next: "要る部分だけを出すコマンドかファイルにして打ち直してください" },
  hold_value_not_text: { reason: "値が UTF-8 の文字ではないので、登録できません。値は預けていません", next: "base64 などで文字にする形のコマンドにして打ち直してください" },
  hold_place_unavailable: { reason: "メモリの上の置き場に書けません。値は預けていません", next: "セッションを再開してから打ち直すか、利用者が値を入れる案（secret_entry）を出してください" },

  // ---- シークレット ----
  held_value_missing: { reason: "預けた値が、PC にもう残っていません", next: "nd-settings hold で値を作り直して預け、新しい ID で案（secret_entry）を出し直してください" },
  runtime_outdated: { reason: "この PC の nd ランタイムは、預けた値（held）をまだ扱えません", next: "フロントの「設定 > アカウント > PC」で nd ランタイムを更新するよう伝えてください。急ぐなら held と held_bytes を外し、利用者が値を入れる案にしてください" },
  too_many_secrets: { reason: "いつも渡すシークレットが、1 つのセッションに渡せる数を超えています", next: "フロントで、いつも渡すものを減らすよう伝えてください" },
  description_required: { reason: "ツールの ID が無いシークレットには、用途（description）が要ります", next: "description を足して、案を出し直してください" },
  description_looks_secret: { reason: "用途に、秘密の値の形をした文字があります", next: "値を案に書かず、用途だけを書いて出し直してください" },
  name_not_allowed: { reason: "この名前は、nd-factory か実行環境が使うので登録できません", next: "別の名前にして、案を出し直してください" },
  received_secret: { reason: "この名前は、ほかのプロジェクトから渡されたシークレットが使っています", next: "値を変えることと、別のプロジェクトへ渡すことは、登録した元のプロジェクトで行うよう伝えてください" },
  name_taken: { reason: "渡し先に、同じ名前のシークレットがあります。上書きはしません", next: "渡し先のものを使い続けるか、渡し先のものを削除してから渡すよう伝えてください" },
  value_required: { reason: "そのシークレットには、まだ値がありません。環境変数かファイルか（secret_kind）を変える案なら、値の入れ直しが要ります", next: "先に元のプロジェクトで値を登録するよう伝えてください。secret_kind を変えるなら、フロントの「設定」の「シークレット」で値と一緒に変えるよう伝えてください" },
  too_many_projects: { reason: "1 つのシークレットを渡せるプロジェクトの上限に達しています", next: "使わない渡し先を取りやめるか、チームのシークレットに登録するよう伝えてください" },
  cloud_key_not_allowed: { reason: "長く使えるクラウドのキーは登録できません", next: "AWS は SSO、Google Cloud は ADC を案内してください" },
} as const satisfies Readonly<Record<string, SettingRefusal>>;

export type SettingRefusalCode = keyof typeof SETTING_REFUSALS;
export const SETTING_REFUSAL_CODES = Object.keys(SETTING_REFUSALS) as readonly SettingRefusalCode[];

// 前の値へ戻す頼み（mode が revert）でだけ、次にすることが違う理由
const REVERT_REFUSALS: Readonly<Record<string, SettingRefusal>> = {
  state_mismatch: {
    reason: "変えた後に、別の変更で今の値が変わっています。後の変更を消さないよう、戻していません",
    next: "今の値を利用者に伝え、前の値で上書きしてよいかを聞いてください。よければ、nd-settings change で前の値に変えてください",
  },
  not_found: {
    reason: "その変更の記録が、このセッションにありません。記録は 90 日で消えます",
    next: "変更の ID が、変えたときに出たものかを確かめてください。記録が消えていれば、nd-settings change で前の値に変えてください",
  },
};

/** 断った理由と次にすること。表に無い理由（新しい版の API が足したもの）は、コードをそのまま理由に入れる。mode は、断られた要求のもの */
export const settingRefusalOf = (code: string, mode?: SettingPlanRequest["mode"]): SettingRefusal =>
  mode === "revert" && Object.hasOwn(REVERT_REFUSALS, code) ? REVERT_REFUSALS[code]! : Object.hasOwn(SETTING_REFUSALS, code) ? SETTING_REFUSALS[code as SettingRefusalCode] : { reason: `サーバーが断りました（${code}）`, next: "この理由を利用者に伝え、フロントの「設定」を案内してください" };

// この口では扱わない頼みの言い方。コマンドの下位の名前（approve・get-secret）でも、案の種類（approval_answer・secret_value）でも同じに見分ける
const REFUSED_ASKS: readonly (readonly [RegExp, SettingRefusalCode])[] = [
  [/^(approve|approval|reject|answer)(-|$)/, "approval_human_only"],
  [/^((get|read|show|reveal|print|export|dump)-secrets?|secrets?-(get|read|show|reveal|print|export|dump|values?))(-|$)/, "secret_value_unreadable"],
];
/** どの役でもできない頼みなら、断る理由のコード。ほかは null */
export const refusedAskOf = (name: string): SettingRefusalCode | null => REFUSED_ASKS.find(([pattern]) => pattern.test(name.replaceAll("_", "-")))?.[1] ?? null;
