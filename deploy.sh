#!/usr/bin/env bash
# Update the hub from GitHub and rebuild/restart it when there are new commits.
#
#   ./deploy.sh           deploy only if origin/main has new commits (cron-friendly: silent otherwise)
#   ./deploy.sh --force   rebuild and restart regardless
#
# Cron (every 5 minutes):
#   */5 * * * * /home/discordbot/bot-hub/deploy.sh >> /home/discordbot/bot-hub/deploy.log 2>&1
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

BRANCH="${DEPLOY_BRANCH:-main}"

if docker compose version >/dev/null 2>&1; then
    compose=(docker compose)
else
    compose=(docker-compose)
fi

git fetch --quiet origin "$BRANCH"
local_rev="$(git rev-parse HEAD)"
remote_rev="$(git rev-parse "origin/$BRANCH")"

if [[ "${1:-}" == "" && "$local_rev" == "$remote_rev" ]]; then
    exit 0
fi

[[ "${1:-}" == "--merged" ]] || echo "$(date -Is) deploying ${remote_rev:0:7}: $(git log -1 --format=%s "$remote_rev")"
git merge --ff-only --quiet "origin/$BRANCH"
# Bash keeps running the old copy of this script; switch to the new one so changed steps apply now.
if [[ "${1:-}" != "--merged" ]] && ! git diff --quiet "$local_rev" HEAD -- deploy.sh; then
    exec "$0" --merged
fi
"${compose[@]}" up -d --build --remove-orphans
docker image prune -f >/dev/null
echo "$(date -Is) done"
