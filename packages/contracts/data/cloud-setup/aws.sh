# AWS の部分。OIDC の ID プロバイダ・ロール・ReadOnlyAccess をこの順に用意する
export AWS_PAGER=''
export AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
cli=aws
account=''
account_id=''
audience=sts.amazonaws.com
read_only=arn:aws:iam::aws:policy/ReadOnlyAccess
mark=nd-factory-setup # 作りかけ（creating）か済み（done）かを持つ、ロールのタグ
host=${issuer#https://}
organization_pattern='service control policy|resource control policy'
login_pattern='ExpiredToken|InvalidClientTokenId|Unable to locate credentials|session has expired|Error loading SSO Token'
billing_pattern='OptInRequired|SubscriptionRequired'
denied_pattern='AccessDenied|not authorized to perform'
not_yet_pattern='NoSuchEntity|MalformedPolicyDocument|ConcurrentModification'

denied_names() { sed -nE 's/.*not authorized to perform: ([A-Za-z0-9-]+:[A-Za-z0-9]+).*/\1/p' "$work/err"; }

# ロールの信頼ポリシーが、この発行者とこのプロジェクトを許すかを、yes・no・undecided で決める。読めない条件と拒否の文は undecided
judge_roles='
  def list: if type == "array" then . elif . == null then [] else [.] end;
  def glob($text): gsub("(?<c>[.+^$(){}|\\[\\]\\\\])"; "\\\(.c)") | gsub("\\*"; ".*") | gsub("\\?"; ".") | . as $re | $text | test("^(?:" + $re + ")$");
  def acts: has("NotAction") or any(.Action | list[]; ascii_downcase | glob("sts:assumerolewithwebidentity"));
  def verdict:
    {(($host + ":aud") | ascii_downcase): $aud, (($host + ":sub") | ascii_downcase): $sub} as $claims
    | [(.Condition // {}) | to_entries[] | (.key | ascii_downcase) as $op | .value | to_entries[]
        | $claims[.key | ascii_downcase] as $actual
        | (.value | list | map(tostring)) as $values
        | {key: (.key | ascii_downcase), ok: (
            if $actual == null or any($values[]; contains("${")) then null
            elif $op == "stringequals" then any($values[]; . == $actual)
            elif $op == "stringequalsignorecase" then any($values[]; ascii_downcase == ($actual | ascii_downcase))
            elif $op == "stringlike" then any($values[]; glob($actual))
            else null end)}]
    | if any(.[]; .ok == false) then "no"
      elif any(.[]; .ok == null) or ((map(.key) | unique | length) < 2) then "undecided"
      else "yes" end;
  .Roles[] | (.AssumeRolePolicyDocument.Statement | list) as $all
  | [$all[] | select(.Effect == "Allow" and (.Principal | type) == "object" and any(.Principal.Federated | list[]; . == $arn))
      | if has("NotAction") then "undecided" elif acts then verdict else "no" end] as $mine
  | {name: .RoleName, value: .Arn, verdict: (
      if any($mine[]; . == "yes") then (if any($all[]; .Effect == "Deny" and acts) then "undecided" else "yes" end)
      elif any($mine[]; . == "undecided") then "undecided"
      else "no" end)}'

# ロールに付いている権限の名前。AWS が用意したものは名前だけ、自分のものはアカウントの番号から、直に書いたものは inline: を付ける
permissions_of() {
  must aws iam list-attached-role-policies --role-name "$1" --output json
  pick '.AttachedPolicies[].PolicyArn | ltrimstr("arn:aws:iam::aws:policy/") | ltrimstr("arn:aws:iam::")' >"$work/permissions"
  must aws iam list-role-policies --role-name "$1" --output json
  pick '.PolicyNames[] | "inline:" + .' >>"$work/permissions"
}

look_cloud() {
  local role
  begin "$text_stepLook" 'iam:GetOpenIDConnectProvider iam:ListRoles iam:ListAttachedRolePolicies iam:ListRolePolicies iam:ListRoleTags'
  must aws sts get-caller-identity --output json
  account=$(pick -r .Account) || exit 1
  provider=arn:aws:iam::$account:oidc-provider/$host
  provider_ready=''
  if call aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$provider" --output json; then
    # ほかのプロジェクトも使うので、対象者を足さずに止まる
    jq -e --arg audience "$audience" '.ClientIDList | index($audience)' "$work/out" >/dev/null || stop "$text_audience" provider "$provider" audience "$audience"
    provider_ready=1
  else
    told NoSuchEntity || fail
  fi
  must aws iam list-roles --output json
  pick -r '.Roles[].RoleName' >"$work/names"
  pick --arg arn "$provider" --arg host "$host" --arg aud "$audience" --arg sub "$subject" "$judge_roles" >"$work/roles"
  undecided=$(jq -s 'map(select(.verdict == "undecided")) | length' "$work/roles")
  jq -r 'select(.verdict == "yes") | .name' "$work/roles" >"$work/usable"
  # 権限を読むのは、結果に出す 20 件まで
  head -n 20 "$work/usable" >"$work/reading"
  while read -r role; do
    permissions_of "$role"
    must aws iam list-role-tags --role-name "$role" --output json
    jq -c --arg name "$role" --slurpfile permissions "$work/permissions" --slurpfile tags "$work/out" --arg mark "$mark" '
      select(.name == $name)
      | {value, name, service_account: null, created: false, permissions: $permissions, creating: any($tags[0].Tags[]; .Key == $mark and .Value == "creating")}' "$work/roles" >>"$work/candidates"
  done <"$work/reading"
  jq -c --slurpfile shown "$work/candidates" 'select(.verdict == "yes") | .value as $value | select(any($shown[]; .value == $value) | not) | {value, name, service_account: null, created: false, permissions: [], creating: false}' "$work/roles" >"$work/rest"
  cat "$work/rest" >>"$work/candidates"
  jq -c '{name, creating}' "$work/candidates" >"$work/plan"
  printf '%s\n' "$provider_ready" >>"$work/plan"
}

# 権限を付けて「済み」にする
finish_role() {
  begin "$text_stepPermission" 'iam:AttachRolePolicy iam:TagRole'
  must aws iam attach-role-policy --role-name "$1" --policy-arn "$read_only"
  must aws iam tag-role --role-name "$1" --tags "Key=$mark,Value=done"
}

make_cloud() {
  local trust role
  if [ -z "$provider_ready" ]; then
    begin "$text_stepProvider" iam:CreateOpenIDConnectProvider
    must aws iam create-open-id-connect-provider --url "$issuer" --client-id-list "$audience" --output json
    fresh=1
  fi
  if [ -s "$work/candidates" ]; then :; else
    begin "$text_stepRole" 'iam:CreateRole iam:TagRole'
    name_for "$work/names"
    trust=$(jq -nc --arg arn "$provider" --arg host "$host" --arg aud "$audience" --arg sub "$subject" '
      {Version: "2012-10-17", Statement: [{Effect: "Allow", Principal: {Federated: $arn}, Action: "sts:AssumeRoleWithWebIdentity", Condition: {StringEquals: {($host + ":aud"): $aud, ($host + ":sub"): $sub}}}]}')
    must aws iam create-role --role-name "$name" --assume-role-policy-document "$trust" --tags "Key=$mark,Value=creating" --output json
    fresh=1
    pick --arg name "$name" '{value: .Role.Arn, name: $name, service_account: null, created: true, permissions: [], creating: true}' >"$work/candidates"
  fi
  jq -r 'select(.creating) | .name' "$work/candidates" >"$work/unfinished"
  while read -r role; do
    finish_role "$role"
  done <"$work/unfinished"
  jq -c 'if .creating then .created = true | .permissions += ["ReadOnlyAccess"] else . end' "$work/candidates" >"$work/finished"
  cp "$work/finished" "$work/candidates"
}
