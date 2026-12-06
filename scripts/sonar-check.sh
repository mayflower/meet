#!/usr/bin/env bash
# Run SonarQube analysis locally against a self-hosted SonarQube or SonarCloud
# instance and fail if the Quality Gate does not pass.
#
# Reads SONARQUBE_URL (or SONAR_HOST_URL) and SONARQUBE_TOKEN (or SONAR_TOKEN)
# from the environment, falling back to .dev/sonar.env or ~/.env (never logged).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT_DIR}"

load_env_file() {
  local env_file="$1"
  if [[ -f "${env_file}" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "${env_file}"
    set +a
  fi
}

if [[ -z "${SONARQUBE_URL:-${SONAR_HOST_URL:-}}" || -z "${SONARQUBE_TOKEN:-${SONAR_TOKEN:-}}" ]]; then
  load_env_file "${ROOT_DIR}/.dev/sonar.env"
fi
if [[ -z "${SONARQUBE_URL:-${SONAR_HOST_URL:-}}" || -z "${SONARQUBE_TOKEN:-${SONAR_TOKEN:-}}" ]]; then
  load_env_file "${HOME}/.env"
fi

SONAR_URL="${SONARQUBE_URL:-${SONAR_HOST_URL:-}}"
SONAR_AUTH_TOKEN="${SONARQUBE_TOKEN:-${SONAR_TOKEN:-}}"
PROJECT_KEY="${SONAR_PROJECT_KEY:-mayflower_meet}"

if [[ -z "${SONAR_URL}" || -z "${SONAR_AUTH_TOKEN}" ]]; then
  echo "ERROR: SONARQUBE_URL and SONARQUBE_TOKEN must be set (env, .dev/sonar.env, or ~/.env)." >&2
  exit 1
fi

SONAR_URL="${SONAR_URL%/}"
CHECK_ONLY=0
if [[ "${1:-}" == "--status-only" ]]; then
  CHECK_ONLY=1
fi

sonar_api() {
  printf 'header = "Authorization: Bearer %s"\n' "${SONAR_AUTH_TOKEN}" \
    | curl -fsS -K - "$@"
}

if [[ "${CHECK_ONLY}" -eq 0 ]]; then
  # Ensure project exists on the SonarQube server before scanning (idempotent).
  EXISTS="$(sonar_api \
    "${SONAR_URL}/api/components/search?qualifiers=TRK&q=${PROJECT_KEY}" \
    | jq -r --arg key "${PROJECT_KEY}" '[.components[] | select(.key == $key)] | length')"
  if [[ "${EXISTS}" -eq 0 ]]; then
    echo "Creating SonarQube project '${PROJECT_KEY}' on ${SONAR_URL}..."
    sonar_api -X POST \
      --data-urlencode "project=${PROJECT_KEY}" \
      --data-urlencode "name=mAIstack meet" \
      --data-urlencode "mainBranch=main" \
      "${SONAR_URL}/api/projects/create" >/dev/null
  fi

  SCANNER_ARGS=(
    "-Dsonar.host.url=${SONAR_URL}"
    "-Dsonar.projectKey=${PROJECT_KEY}"
    "-Dsonar.qualitygate.wait=true"
    "-Dsonar.scm.disabled=false"
  )

  if command -v sonar-scanner >/dev/null 2>&1; then
    SONAR_TOKEN="${SONAR_AUTH_TOKEN}" sonar-scanner "${SCANNER_ARGS[@]}"
  else
    mkdir -p "${HOME}/.sonar/cache"
    docker run --rm \
      -e "SONAR_TOKEN=${SONAR_AUTH_TOKEN}" \
      -v "${ROOT_DIR}:/usr/src" \
      -v "${HOME}/.sonar/cache:/opt/sonar-scanner/.sonar/cache" \
      -w /usr/src \
      docker.io/sonarsource/sonar-scanner-cli:11 \
      "${SCANNER_ARGS[@]}"
  fi
fi

# Print concise Quality Gate & open-issue summary (never prints token)
QG_JSON="$(sonar_api \
  "${SONAR_URL}/api/qualitygates/project_status?projectKey=${PROJECT_KEY}")"
QG_STATUS="$(printf '%s' "${QG_JSON}" | jq -r '.projectStatus.status')"
echo "SonarQube Quality Gate (${PROJECT_KEY}): ${QG_STATUS}"

ISSUES_JSON="$(sonar_api \
  "${SONAR_URL}/api/issues/search?componentKeys=${PROJECT_KEY}&resolved=false&ps=20&s=SEVERITY&asc=false")"
ISSUE_TOTAL="$(printf '%s' "${ISSUES_JSON}" | jq -r '.total')"
echo "Open SonarQube issues: ${ISSUE_TOTAL}"
if [[ "${ISSUE_TOTAL}" -gt 0 ]]; then
  printf '%s' "${ISSUES_JSON}" | jq -r \
    '.issues[] | "  [\(.severity)] \(.rule) \(.component | sub("^[^:]+:"; "")):\(.line // 0) - \(.message)"'
fi

if [[ "${QG_STATUS}" != "OK" && "${QG_STATUS}" != "NONE" ]]; then
  echo "SonarQube Quality Gate failed (${QG_STATUS})." >&2
  exit 1
fi
