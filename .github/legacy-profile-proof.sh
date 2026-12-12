#!/usr/bin/env bash
set -Eeuo pipefail
source_root=$PWD
node_bin=$(command -v node)
proxy=${HTTPS_PROXY:-${https_proxy:-}}
[[ $(cat /proc/1/comm) == systemd ]] || { echo 'INCONCLUSIVE: systemd is not PID 1'; exit 2; }
account=oc-legacy-$RANDOM-$$
home=/home/$account
sudo useradd --create-home --home-dir "$home" --shell /bin/bash "$account"
uid=$(id -u "$account")
cleanup() {
  status=$?
  trap - EXIT
  sudo loginctl disable-linger "$account" || status=2
  sudo systemctl stop "user-$uid.slice" || status=2
  sudo userdel -r "$account" || status=2
  exit "$status"
}
trap cleanup EXIT
sudo loginctl enable-linger "$account"
sudo systemctl start "user@$uid.service"
export OPENCLAW_BUILD_PRIVATE_QA=0
pnpm build:ci-artifacts
sudo -u "$account" env -i HOME="$home" USER="$account" LOGNAME="$account" PATH="$(dirname "$node_bin"):/usr/local/bin:/usr/bin:/bin" XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" HTTPS_PROXY="$proxy" HTTP_PROXY="$proxy" NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-}" bash -s -- "$source_root" "$node_bin" <<'PROBE'
set -Eeuo pipefail
source_root=$1
node_bin=$2
ctl() { systemctl --user "$@"; }
ctl show-environment >/dev/null
systemctl --version | head -n1
mkdir -p "$HOME/old"
npm install --prefix "$HOME/old" --no-audit --no-fund openclaw@2026.6.35
old="$HOME/old/node_modules/openclaw/openclaw.mjs"
current="$source_root/openclaw.mjs"
port=$("$node_bin" -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
legacy=openclaw-work.service
canonical=openclaw-gateway-work.service
dir="$HOME/.config/systemd/user"
state="$HOME/.openclaw-work"
for unit in "$canonical" "$legacy"; do
  other=$legacy; [[ $unit == "$legacy" ]] && other=$canonical
  mkdir -p "$state"
  "$node_bin" - "$state/openclaw.json" "$port" <<'CONFIG'
const fs=require('fs');fs.writeFileSync(process.argv[2],JSON.stringify({gateway:{mode:'local',bind:'loopback',port:Number(process.argv[3])},...(process.env.HTTPS_PROXY ? {proxy:{proxyUrl:process.env.HTTPS_PROXY}} : {})}),{mode:0o600});
CONFIG
  echo "Creating $unit with released OpenClaw 2026.6.35"
  OPENCLAW_SYSTEMD_UNIT="$unit" "$node_bin" "$old" --profile work gateway install --force
  ctl stop "$unit"
  cp "$dir/$unit" "$HOME/original-unit"
  [[ ! -e "$dir/$other" ]]
  [[ $(ctl is-enabled "$unit") == enabled ]]
  echo "BEFORE $unit; OPENCLAW_SYSTEMD_UNIT unset"
  rc=0
  "$node_bin" "$current" --profile work gateway install --force >"$HOME/output" 2>&1 || rc=$?
  echo "AFTER $unit exit=$rc"
  cat "$HOME/output"
  ctl show "$unit" -p LoadState -p ActiveState -p UnitFileState -p FragmentPath
  if [[ $unit == "$legacy" && $rc != 0 ]] && grep -Fq 'Service files changed during installation' "$HOME/output"; then
    cmp "$HOME/original-unit" "$dir/$unit"
    [[ ! -e "$dir/$other" ]]
    [[ $(ctl is-enabled "$unit") == enabled ]]
    echo 'REPRODUCED: legacy install rolled back unchanged; canonical control passed'
    exit 42
  fi
  [[ $rc == 0 && ! -e "$dir/$other" ]]
  cmp "$HOME/original-unit" "$dir/$unit.bak"
  grep -Fq "OPENCLAW_SYSTEMD_UNIT=$unit" "$dir/$unit"
  [[ $(ctl is-enabled "$unit") == enabled ]]
  echo "PASS: $unit replaced in place with backup and no sibling"
  ctl disable --now "$unit"
  rm "$dir/$unit" "$dir/$unit.bak"
  ctl daemon-reload
  mv "$state" "$HOME/$unit.state"
done
echo 'PASS: both stock-created service reinstalls'
PROBE
