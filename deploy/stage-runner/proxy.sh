#!/usr/bin/env bash
# T3-CUSTOM(stage): Reverse-proxy registration for the test runner.
set -euo pipefail

SERVICE_NAME="stage-runner-proxy"
NETWORK_NAME="bk-dev"
TARGET_ADDRESS="10.31.39.131:18088"
# A page load fans out across many JS chunks; socat's default backlog of 5
# overflows during that burst and leaves clients with asset 502s/timeouts.
LISTEN_ADDRESS="tcp-listen:18088,fork,reuseaddr,backlog=1024"

labels=(
  --label-add "traefik.enable=true"
  --label-add "traefik.http.services.stagerunner.loadbalancer.server.port=18088"
  --label-add "traefik.http.routers.stagerunner.entrypoints=web"
  --label-add 'traefik.http.routers.stagerunner.rule=Host(`stagerunner.dev.beknown.live`)'
  --label-add "traefik.http.routers.stagerunner.middlewares=stagerunner-https-redirect"
  --label-add "traefik.http.middlewares.stagerunner-https-redirect.redirectscheme.scheme=https"
  --label-add "traefik.http.middlewares.stagerunner-https-redirect.redirectscheme.permanent=true"
  --label-add "traefik.http.routers.stagerunner-secure.entrypoints=websecure"
  --label-add 'traefik.http.routers.stagerunner-secure.rule=Host(`stagerunner.dev.beknown.live`)'
  --label-add "traefik.http.routers.stagerunner-secure.tls.certresolver=le"
)

if sudo docker service inspect "$SERVICE_NAME" >/dev/null 2>&1; then
  sudo docker service update \
    --force \
    "${labels[@]}" \
    --args "$LISTEN_ADDRESS tcp:$TARGET_ADDRESS" \
    "$SERVICE_NAME"
else
  sudo docker service create \
    --name "$SERVICE_NAME" \
    --network "$NETWORK_NAME" \
    "${labels[@]/--label-add/--label}" \
    alpine/socat:latest \
    "$LISTEN_ADDRESS" \
    "tcp:$TARGET_ADDRESS"
fi
