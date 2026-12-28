# クラウドの CLI の使い方の案内。CLI を入れたイメージのセッションにだけ足す
cloud_guide() {
  if [ -e "$secrets/cloud/aws-token" ]; then
    echo '- AWS は、nd-factory が渡した 1 時間の証明で、--profile を付けなければ、そのまま使える。証明は自動で入れ替わる。'
  fi
  if [ -e "$secrets/cloud/gcp-token" ]; then
    echo '- Google Cloud は、nd-factory が渡した 1 時間の証明で、gcloud と SDK の両方が、そのまま使える。証明は自動で入れ替わる。'
  fi
  if command -v aws > /dev/null; then
    local sessions name
    sessions=$(aws_sso_sessions)
    if [ -z "$sessions" ]; then
      echo '- AWS の認証が要るときは、aws sso login --use-device-code --profile <プロファイル名> を裏で起動し、出た URL とコードを会話に出して、利用者がログインするのを待つ。プロファイル名は $AWS_CONFIG_FILE のファイルにある。'
    else
      while IFS= read -r name; do
        cat << EOF
- AWS（sso-session「$name」）の認証が要るときは、aws sso login --use-device-code --sso-session $name を裏で起動し、出た URL とコードを会話に出して、利用者がログインするのを待つ。使うプロファイルが \$AWS_CONFIG_FILE のファイルに既にあれば、ログインの後にそれを --profile で使う。無ければ、次の順で足す。
  1. aws sso list-accounts --region <sso_region> --access-token "\$(jq -r .accessToken ~/.aws/sso/cache/\$(printf %s $name | sha1sum | cut -c1-40).json)" で、割り当てられたアカウントを読む。sso_region は \$AWS_CONFIG_FILE のファイルにある。token を会話に出さない。
  2. aws sso list-account-roles --account-id <アカウント ID> に同じ --region と --access-token を付けて、ロールを読む。
  3. アカウントもロールも、1 つだけならそのまま使う。2 つ以上なら、名前を会話に出して利用者に選んでもらう。
  4. nd-aws-profile --sso-session $name --account <アカウント ID> --role <ロール名> --region <使うリージョン> を打ち、出たプロファイル名を --profile に付けて使う。--region は、分からなければ省く。シークレットが届き直しても、足したプロファイルは残る。
EOF
      done <<< "$sessions"
    fi
  fi
  if command -v gcloud > /dev/null; then
    echo '- Google Cloud は、環境変数 GOOGLE_APPLICATION_CREDENTIALS があれば、gcloud と SDK の両方がその ADC で認証される。gcloud auth login は要らない。'
  fi
}
tell_cloud() {
  cloud_guide
}
