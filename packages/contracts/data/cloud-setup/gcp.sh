# Google Cloud の部分。API・プール・プロバイダ・roles/viewer をこの順に用意する
export CLOUDSDK_CORE_DISABLE_PROMPTS=1
cli=gcloud
account=''
account_id=''
mark=nd-factory-setup # 作りかけ（:creating）か済み（:done）かを持つ、プールの説明文
organization_pattern='constraints/|organization policy|org policy'
login_pattern='gcloud auth login|Reauthentication|invalid_grant|UNAUTHENTICATED'
billing_pattern='billing must be enabled|billing account|BILLING_DISABLED'
denied_pattern='PERMISSION_DENIED|does not have permission|permission.* denied|IAM_PERMISSION_DENIED'
not_yet_pattern='NOT_FOUND|does not exist|SERVICE_DISABLED|has not been used in project|ABORTED|concurrent policy changes'

denied_names() {
  grep -Eio "permission:? '?[a-z]+([./][a-z]+)+" "$work/err" | sed -E "s/^[A-Za-z]+:? '?//; s#\.googleapis\.com/#.#"
}

# プロバイダが、この発行者とこのプロジェクトを許すかを、yes・no・undecided で決める。読めない条件は undecided
judge_providers='
  def literal: (capture("^(?:assertion\\.sub|google\\.subject)\\s*==\\s*(?<q>[\u0027\"])(?<v>[^\u0027\"\\\\]*)(?<r>[\u0027\"])$") | select(.q == .r) | .v) // null;
  .[] | select(.oidc.issuerUri == $issuer and .state == "ACTIVE" and (.disabled | not))
  | ((.attributeCondition // "") | sub("^\\s+"; "") | sub("\\s+$"; "")) as $condition
  | ("//iam.googleapis.com/" + .name) as $value
  | {value: $value, pool: $pool, creating: $creating, created: false, verdict: (
      if .attributeMapping["google.subject"] == "assertion.sub" | not then "no"
      elif ((.oidc.allowedAudiences // []) | length) > 0 and (.oidc.allowedAudiences | index($value)) == null then "no"
      elif $condition == "" or ($condition | literal) == $subject then "yes"
      elif ($condition | literal) == null then "undecided"
      else "no" end)}'

# 使えるプロバイダごとに、直に使う形と、サービスアカウントを通す形の候補を作り、今の権限を添える。
# プールの全体と属性（principalSet）に付いたものも数える。サービスアカウントへの権限は「ロール (アドレス)」の形で出す
list_candidates='
  def member_of($pool): any(.members[]?; . == "principal://iam.googleapis.com/" + $pool + "/subject/" + $subject
    or startswith("principalSet://iam.googleapis.com/" + $pool + "/")
    or (startswith("principalSet://cloudresourcemanager.googleapis.com/") and endswith("/type/WorkloadIdentityPool")));
  def held_by($email): any(.members[]?; . == "serviceAccount:" + $email
    or (startswith("principalSet://cloudresourcemanager.googleapis.com/") and endswith("/type/ServiceAccount")));
  . as $provider
  | [$bindings[] | select(member_of($provider.pool)) | .role] as $direct
  | [$accounts[] | .email as $email | [.bindings[] | select(member_of($provider.pool)) | .role] as $roles | select($roles | length > 0) | {email: $email, roles: $roles}] as $through
  | [$through[] | select(any(.roles[]; . == "roles/iam.workloadIdentityUser" or . == "roles/iam.serviceAccountTokenCreator"))] as $usable
  | (if ($usable | length) == 0 or ($direct | length) > 0 or $provider.created then
      {service_account: null, permissions: ($direct + (if $provider.created then ["roles/viewer"] else [] end) + [$through[] | .email as $email | .roles[] | . + " (" + $email + ")"])}
    else empty end),
    ($usable[] | .email as $email | {service_account: $email, permissions: ($direct + [$bindings[] | select(held_by($email)) | .role])})
  | . + ($provider | {value, pool, created, creating})'

# 読めなくても止めず、ほかにも権限があるかもしれない印を立てる
call_or_hide() {
  if call "$@"; then return 0; fi
  if told "$denied_pattern"; then hidden=true; else fail; fi
  return 1
}

choose_project() {
  local number
  account_id=${CLOUDSDK_CORE_PROJECT:-$(gcloud config get-value project 2>/dev/null </dev/null)}
  account_id=${account_id:-${GOOGLE_CLOUD_PROJECT:-${DEVSHELL_PROJECT_ID:-}}}
  if [ -n "$account_id" ]; then return; fi
  must gcloud projects list --format=json
  pick -r '.[].projectId' >"$work/projects"
  if [ -s "$work/projects" ] && { : </dev/tty; } 2>/dev/null; then :; else stop "$text_noProject"; fi
  say "$text_chooseProject"
  grep -n '' "$work/projects" | sed 's/:/) /' >&2
  while [ -z "$account_id" ]; do
    printf '> ' >&2
    read -r number </dev/tty || stop "$text_noProject"
    case $number in
      '' | *[^0-9]*) ;;
      *) account_id=$(sed -n "${number}p" "$work/projects") ;;
    esac
  done
}

# プロジェクトと、その上のフォルダと組織に付いた権限を集める
read_bindings() {
  local type id
  must gcloud projects get-iam-policy "$account_id" --format=json
  pick '.bindings[]? | {role, members}' >"$work/bindings"
  if call_or_hide gcloud projects get-ancestors "$account_id" --format=json; then
    pick -r '.[] | select(.type == "folder" or .type == "organization") | .type + " " + .id' >"$work/ancestors"
  else
    : >"$work/ancestors"
  fi
  while read -r type id; do
    if [ "$type" = folder ]; then set -- resource-manager folders; else set -- organizations; fi
    if call_or_hide gcloud "$@" get-iam-policy "$id" --format=json; then
      pick '.bindings[]? | {role, members}' >>"$work/bindings"
    fi
  done <"$work/ancestors"
}

# サービスアカウントごとに、だれに何を許しているかを集める
read_accounts() {
  local email
  : >"$work/accounts"
  if [ -s "$work/providers" ]; then :; else return 0; fi
  call_or_hide gcloud iam service-accounts list --project="$account_id" --format=json || return 0
  pick -r '.[] | select(.disabled | not) | .email' >"$work/emails"
  while read -r email; do
    if call_or_hide gcloud iam service-accounts get-iam-policy "$email" --project="$account_id" --format=json; then
      pick --arg email "$email" '{email: $email, bindings: [.bindings[]? | {role, members}]}' >>"$work/accounts"
    fi
  done <"$work/emails"
}

# プールごとにプロバイダを調べる。プロバイダの無い作りかけのプールは、続きから使うので覚える
read_pools() {
  local name creating mine
  : >"$work/judged"
  resumed=''
  mine=nd-factory-$(printf '%s' "$subject" | sha256_of | cut -c 1-16)
  must gcloud iam workload-identity-pools list --location=global --show-deleted --project="$account_id" --format=json
  pick -r '.[].name | split("/") | last' >"$work/names"
  pick -r --arg mark "$mark:creating" '.[] | select(.state == "ACTIVE" and (.disabled | not)) | (.name | split("/") | last) + " " + (.description == $mark | tostring)' >"$work/pools"
  while read -r name creating; do
    must gcloud iam workload-identity-pools providers list --workload-identity-pool="$name" --location=global --show-deleted --project="$account_id" --format=json
    pick --arg issuer "$issuer" --arg subject "$subject" --arg pool "projects/$account/locations/global/workloadIdentityPools/$name" --argjson creating "$creating" "$judge_providers" >>"$work/judged"
    case $creating$name in
      "true$mine"*) if jq -e 'length == 0' "$work/out" >/dev/null; then resumed=$name; fi ;;
    esac
  done <"$work/pools"
}

judge() {
  jq -c 'select(.verdict == "yes")' "$work/judged" >"$work/providers"
  undecided=$(jq -s 'map(select(.verdict == "undecided")) | length' "$work/judged")
}

candidates_of() {
  jq -c --arg subject "$subject" --slurpfile bindings "$work/bindings" --slurpfile accounts "$work/accounts" "$list_candidates" "$work/providers" >"$work/candidates"
}

look_cloud() {
  begin "$text_stepLook" 'resourcemanager.projects.get resourcemanager.projects.getIamPolicy serviceusage.services.list iam.workloadIdentityPools.list iam.workloadIdentityPoolProviders.list'
  if [ -z "$account_id" ]; then choose_project; fi
  must gcloud projects describe "$account_id" --format=json
  account=$(pick -r .projectNumber) || exit 1
  account_id=$(pick -r .projectId) || exit 1
  must gcloud services list --enabled --project="$account_id" --format=json
  # sts はセッションの中で証明を替えるときに初めて使うので、gcloud が有効にするかを聞く機会が無い
  pick -r '[.[].config.name] as $on | ("iam", "sts", "iamcredentials", "cloudresourcemanager") + ".googleapis.com" | . as $name | select($on | index($name) | not)' >"$work/missing"
  read_bindings
  # iam が無効なら、プールを読めない。使えるものも無い
  if grep -qx iam.googleapis.com "$work/missing"; then
    : >"$work/judged"
    : >"$work/names"
    resumed=''
  else
    read_pools
  fi
  judge
  read_accounts
  candidates_of
  { jq -c '{value, creating}' "$work/candidates"; cat "$work/missing"; printf '%s\n' "$resumed"; } >"$work/plan"
}

# 権限を付けて「済み」にする
finish_pool() {
  begin "$text_stepPermission" 'resourcemanager.projects.setIamPolicy iam.workloadIdentityPools.update'
  must gcloud projects add-iam-policy-binding "$account_id" --member="principal://iam.googleapis.com/$1/subject/$subject" --role=roles/viewer --condition=None --format=json
  must gcloud iam workload-identity-pools update "${1##*/}" --location=global --description="$mark:done" --project="$account_id"
}

make_cloud() {
  local before pool
  if [ -s "$work/missing" ]; then
    begin "$text_stepServices" serviceusage.services.enable
    before=$(cat "$work/candidates")
    # shellcheck disable=SC2046 # API の名前ごとに分けて渡す
    must gcloud services enable $(cat "$work/missing") --project="$account_id"
    fresh=1
    look
    if [ -z "$seen" ] || [ "$before" = "$(cat "$work/candidates")" ]; then :; else stop "$text_changed"; fi
  fi
  if [ -s "$work/providers" ]; then :; else
    name=$resumed
    if [ -z "$name" ]; then
      begin "$text_stepPool" iam.workloadIdentityPools.create
      name_for "$work/names"
      must gcloud iam workload-identity-pools create "$name" --location=global --display-name=nd-factory --description="$mark:creating" --project="$account_id"
      fresh=1
    fi
    begin "$text_stepProvider" iam.workloadIdentityPoolProviders.create
    must gcloud iam workload-identity-pools providers create-oidc nd-factory --location=global --workload-identity-pool="$name" --issuer-uri="$issuer" \
      --attribute-mapping='google.subject=assertion.sub,attribute.user_id=assertion.user_id' --attribute-condition="assertion.sub == '$subject'" --project="$account_id"
    fresh=1
    jq -nc --arg pool "projects/$account/locations/global/workloadIdentityPools/$name" '{value: ("//iam.googleapis.com/" + $pool + "/providers/nd-factory"), pool: $pool, creating: true}' >"$work/providers"
  fi
  jq -r 'select(.creating) | .pool' "$work/providers" | sort -u >"$work/unfinished"
  while read -r pool; do
    finish_pool "$pool"
  done <"$work/unfinished"
  jq -c '.created = .creating' "$work/providers" >"$work/finished"
  cp "$work/finished" "$work/providers"
  candidates_of
}
