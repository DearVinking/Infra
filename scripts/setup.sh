#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

repo="${1:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
echo "目标仓库: $repo"

if [[ ! -d .secrets ]]; then
  cp -r secrets.example .secrets
  echo "已从 secrets.example 生成 .secrets/，请填写其中的值后重新运行本脚本。"
  exit 0
fi

apply_env_file() {
  local file="$1" env="${2:-}" line key value set_count=0 skip=()
  local -a scope=(-R "$repo")
  [[ -n "$env" ]] && scope+=(--env "$env")

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    key="${line%%=*}"
    value="${line#*=}"
    key="${key//[[:space:]]/}"
    if [[ "$env" == plugin-preview || "$env" == plugin-official ]]; then
      case "$key" in
        ASTX_SIGN_IDENTITY|ASTX_CERTIFICATE_P12_BASE64|ASTX_CERTIFICATE_PASSWORD) continue ;;
      esac
    fi
    if [[ -z "$value" ]]; then
      skip+=("$key")
      continue
    fi
    if [[ "$key" == "SPARKLE_PUBLIC_KEY" || "$key" == "ASTX_SIGN_IDENTITY" ]]; then
      gh variable set "$key" "${scope[@]}" --body "$value"
    elif [[ "$value" == @* ]]; then
      if [[ ! -f "${value#@}" ]]; then
        echo "  [警告] $key 指向的文件不存在，跳过: ${value#@}" >&2
        skip+=("$key")
        continue
      fi
      gh secret set "$key" "${scope[@]}" < "${value#@}"
    else
      printf '%s' "$value" | gh secret set "$key" "${scope[@]}"
    fi
    set_count=$((set_count + 1))
  done < "$file"

  echo "  已写入 $set_count 个 secret${skip[*]:+；留空跳过: ${skip[*]}}"
}

if [[ "$repo" == "DearVinking/Astrionyx-Plugins" ]]; then
  echo "仓库级调度配置（.secrets/plugins-repo.env）"
  apply_env_file .secrets/plugins-repo.env
  gh secret list -R "$repo"
  exit 0
fi

ENVIRONMENTS=(yohaku astrionyx astrionyx-release plugin-preview plugin-official streak)
repo_file=.secrets/repo.env

echo "创建 environments..."
for env in "${ENVIRONMENTS[@]}"; do
  gh api -X PUT "repos/$repo/environments/$env" --silent
done

echo "仓库级配置（${repo_file}）"
apply_env_file "$repo_file"

for env in "${ENVIRONMENTS[@]}"; do
  file=".secrets/$env.env"
  if [[ ! -f "$file" ]]; then
    echo "environment ${env}：没有 ${file}，跳过"
    continue
  fi
  echo "environment ${env}（${file}）"
  apply_env_file "$file" "$env"
done

echo
echo "当前 secrets："
gh secret list -R "$repo"
for env in "${ENVIRONMENTS[@]}"; do
  echo "--- $env ---"
  gh secret list -R "$repo" --env "$env"
done
