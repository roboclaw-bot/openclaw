#!/usr/bin/env bash
# Standalone GitHub-hosted PUBLIC bot-fork procedure, not an AWS wrapper.
set -Eeuo pipefail
C=60c74570dbbfdc5f46dbca9aae25401cc2ef51b4
T=20fbff8da5dc328fa95c02df9ad5224f3d909daf
B=36b97901cbbf32704ca0e11aebc582fbb7b87812
IMAGE=node:24.22.1-trixie@sha256:65f2a832ba8374f622bf691e122d556692861f4a63759c3b7120356d4460e95c
repo=https://github.com/openclaw/openclaw.git
verify=$(realpath "$(dirname "$0")/verify.py")
[[ $EXECUTION_ENVIRONMENT == github-hosted && $GITHUB_REPOSITORY == roboclaw-bot/openclaw && $GITHUB_EVENT_NAME == push && $GITHUB_REF == refs/heads/proof/pr-200869-60c74570 && $WORKFLOW_REVISION == "$GITHUB_SHA" && $GITHUB_RUN_ATTEMPT == 1 ]]
[[ $(uname -sm) == 'Linux x86_64' && ! -e /.dockerenv && -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} ]]
[[ $(docker context inspect --format '{{(index .Endpoints "docker").Host}}') == unix:///var/run/docker.sock ]]
[[ $(docker info --format '{{.OSType}}') == linux && $(docker info --format '{{.NCPU}}') -ge 4 ]]
memory=$(docker info --format '{{.MemTotal}}'); ((memory >= 14*1024*1024*1024))
docker buildx version
w=$(mktemp -d "$RUNNER_TEMP/pr200869.XXXXXXXX"); src=$w/source; harness=$w/harness; e=$w/evidence; pkg=$w/package
mkdir "$e" "$pkg" "$w/clean-home"; pack=$pkg/openclaw-current.tgz
# All files/containers/volumes stay on this one disposable VM. Do not publish caches or artifacts.
# Only remove stock, unneeded SDKs on this newly allocated standard VM, before fetching contributor code.
for sdk in /usr/local/lib/android /usr/share/dotnet /usr/local/.ghcup /opt/ghc /opt/hostedtoolcache/CodeQL; do
  if [[ -d $sdk && ! -L $sdk ]]; then sudo rm -rf --one-file-system -- "$sdk"; fi
done
for disk in "$w" "$(docker info --format '{{.DockerRootDir}}')"; do
  free=$(df -B1 --output=avail "$disk" | tail -1); printf 'Free bytes on %s: %s\n' "$disk" "$free"
  # GitHub documents 14 GB, not the separate lease's conservative 64-GiB reserve.
  ((free >= 14000000000)) || { echo 'Insufficient temporary disk; no paid or larger-runner fallback' >&2; exit 1; }
done
for p in "$src" "$harness"; do git init -q "$p"; done
git -C "$src" fetch -q --depth=1 --no-tags "$repo" refs/pull/200869/head
test "$(git -C "$src" rev-parse FETCH_HEAD)" = "$C"; git -C "$src" checkout -q --detach FETCH_HEAD
test "$(git -C "$src" rev-parse 'HEAD^{tree}')" = "$T"
git -C "$harness" fetch -q --depth=1 --no-tags "$repo" "$B"; git -C "$harness" checkout -q --detach FETCH_HEAD
test "$(git -C "$harness" rev-parse HEAD)" = "$B"
for path in scripts test/fixtures/sqlite .dockerignore package.json; do
  test "$(git -C "$harness" rev-parse "HEAD:$path")" = "$(git -C "$src" rev-parse "HEAD:$path")"
done
python3 -I "$verify" registry "$e"
# Candidate code is confined to an unprivileged build container, not the Actions shell. No engine socket,
# controller, harness, GitHub env/files, auth, host HOME, SSH agent, caches or other repositories mounted.
name=pr200869-build-$GITHUB_RUN_ID
finish() { rc=$?; trap - EXIT; docker rm -f "$name" >/dev/null 2>&1 || :; exit "$rc"; }; trap finish EXIT
printf 'Controller %s; candidate %s; tree %s; trusted harness %s\n' "$GITHUB_SHA" "$C" "$T" "$B"
# The single-quoted program expands only inside the isolated build container.
# shellcheck disable=SC2016
timeout --kill-after=30s 78m docker run --rm --init --name "$name" --cpus=4 --memory=13g --memory-swap=13g --pids-limit=1024 --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" -e HOME=/tmp/build-home -e CI=true -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  -v "$src:/src" -v "$pkg:/out" -w /src "$IMAGE" bash -euc '
    trap '\''printf "%s\n" "$phase" > /out/build-failed-phase'\'' ERR; phase=toolchain
    mkdir -p "$HOME/bin"; export PATH="$HOME/bin:$PATH"
    test "$(node -p process.versions.node)" = 24.22.1
    corepack enable --install-directory "$HOME/bin"; test "$(pnpm --version)" = 12.15.0
    phase=install; pnpm install --frozen-lockfile
    phase=pack; node scripts/package-openclaw-for-docker.mjs --allow-unreleased-changelog --output-dir /out --output-name openclaw-current.tgz
  ' >"$w/build.log" 2>&1 || { rc=$?; phase=container-or-timeout; if [[ -f $pkg/build-failed-phase && ! -L $pkg/build-failed-phase ]]; then p=$(head -c 32 "$pkg/build-failed-phase"); case "$p" in toolchain|install|pack) phase=$p;; esac; fi; printf 'Build failed: stage=%s exit=%d\n' "$phase" "$rc"; exit "$rc"; }
[[ -f $pack && ! -L $pack ]]; tar -xOzf "$pack" package/dist/build-info.json > "$e/candidate-build.json"
jq -e --arg c "$C" '.commit==$c and .version=="2026.12.3" and (.buildId|type=="string" and length>0)' "$e/candidate-build.json" >/dev/null
(cd "$pkg" && sha256sum openclaw-current.tgz) > "$e/package.sha256"; cat "$e/package.sha256"
# Remove only this job's untrusted build tree and image: neither is reused by the observing harness.
rm -rf -- "$src"; docker image rm "$IMAGE" >/dev/null
cd "$harness"; before_containers=$(docker ps -aq | sort); before_volumes=$(docker volume ls -q | sort)
[[ ! -e .cache/published-driver-install ]]; bad=0
for v in 2026.12.3 2026.11.7; do
  (cd "$pkg" && sha256sum -c "$e/package.sha256"); mkdir "$e/$v"; r=0
  timeout --kill-after=30s 20m env -i PATH="$PATH" HOME="$w/clean-home" CI=true OPENCLAW_PUBLISHED_DRIVER_LEGACY_SQLITE=1 \
    bash scripts/e2e/published-driver-update-docker.sh "$pack" "$e/$v" "$v" >"$w/cell-$v.log" 2>&1 || r=$?
  printf '%d\n' "$r" > "$e/$v/cell.exit"; printf '%s cell exit=%d\n' "$v" "$r"
  if ((r)); then
    phase=$(head -c 80 "$e/$v/phase.txt" 2>/dev/null || :); [[ $phase =~ ^[a-zA-Z0-9_-]{1,64}$ ]] || phase=unknown
    seeded=no; [[ ! -f $e/$v/sqlite-seeded.json ]] || seeded=observed-unvalidated
    printf 'Cell failed: release=%s phase=%s sqlite-seed-file=%s exit=%d\n' "$v" "$phase" "$seeded" "$r"; bad=1
  fi
done
after_containers=$(docker ps -aq | sort); after_volumes=$(docker volume ls -q | sort)
[[ $after_containers == "$before_containers" && $after_volumes == "$before_volumes" ]] || { echo 'Container/volume cleanup not confirmed'; exit 1; }
((bad==0)); (cd "$pkg" && sha256sum -c "$e/package.sha256")
python3 -I "$verify" verify "$e" > "$w/verified.json" 2>"$w/verifier.log" || { echo 'Evidence verification failed; no result accepted'; exit 1; }
# Do not attach stale proof to a changed PR head even if the two cells passed.
test "$(git ls-remote "$repo" refs/pull/200869/head | cut -f1)" = "$C"
# Only machine-validated fields from synthetic records go into the public log. No config, env or raw CLI stdout.
python3 -I - "$w/verified.json" "$e" >"$w/validated-markers" 2>"$w/projection.log" <<'PY' || { echo 'Receipt projection failed; no result accepted'; exit 1; }
import hashlib,json,re,sys
from pathlib import Path
r=json.loads(Path(sys.argv[1]).read_text()); e=Path(sys.argv[2]); h=lambda x: isinstance(x,str) and re.fullmatch('[0-9a-f]{64}',x)
for row in r:
    if not re.fullmatch('[0-9a-fA-F-]{36}',row['runId']) or not all(map(h,row['stores'].values())): raise ValueError('bad receipt fields')
    clean={k:row[k] for k in ('driver','runId','readyz','stores')}; clean['candidateBuildId']=json.loads((e/'candidate-build.json').read_text())['buildId']
    if not re.fullmatch('[A-Za-z0-9._:+-]{1,200}',clean['candidateBuildId']): raise ValueError('invalid build id')
    raw=(e/row['driver']/'update.stdout').read_bytes(); update=json.loads(raw[raw.index(b'{'):]); clean['updateStdoutSha256']=hashlib.sha256(raw).hexdigest()
    clean['packageSha256']=(e/'package.sha256').read_text().split()[0]; clean['candidateCommit']=json.loads((e/'candidate-build.json').read_text())['commit']
    folder=e/row['driver']; grade=row['baselineServingVerification']; ro=row['rollbackOutcome']; rb=None if ro is None else ro['status']
    if grade not in ('version-and-build-id','version-only') or rb not in (None,'not-needed','not-attempted'): raise ValueError('unknown result grade')
    clean['baselineServingVerification']=grade; clean['rollbackOutcome']=rb
    clean['baselineBuildId']=json.loads((folder/'inputs.json').read_text())['driverBuild']['buildId']; clean['sqliteReclamation']={}
    for phase in ['sqlite-before-update','sqlite-after-stop','sqlite-after-repeat']:
        for entry in json.loads((folder/(phase+'.json')).read_text()):
            assert entry['path'] in clean['stores']; measures={k:entry[k] for k in ('mode','fileBytes','walBytes','freePages')}
            if not all(type(x) is int and 0<=x<=2**53 for x in measures.values()): raise ValueError('unexpected measurements')
            clean['sqliteReclamation'].setdefault(entry['path'],{})[phase]=measures
    if isinstance(row['receipt'],list):
        worker=next(s for s in update['steps'] if s.get('name')=='openclaw doctor' and s.get('exitCode')==0 and re.search(r'(?:^|/)update-migrated-finalize\.worker\.js\s+--doctor(?:\s|$)',s.get('command','')))
        clean['worker']={'step':worker['name'],'exitCode':worker['exitCode'],'argvSuffix':re.search(r'(update-migrated-finalize\.worker\.js\s+--doctor)(?:\s|$)',worker['command'])[1].split()}
        clean['doctor']=[]
        for step in update['steps']:
            if step.get('name',step.get('step'))!='database migration writes': continue
            diag=step['diagnostics']; interval=next((x for x in diag if x.startswith('Doctor interval openclaw doctor; ')),None)
            if not interval: continue
            pre,post=re.search(r'from SHA-256 ([a-f0-9]{64}) to SHA-256 ([a-f0-9]{64})\.$',interval).groups()
            observed=next(b for b in row['receipt'] if b['interval']=='openclaw doctor' and b['from']==pre and b['to']==post)
            paths={}
            for line in diag:
                m=re.fullmatch(r'Database write fingerprint: (/.+); ([a-f0-9]{64})',line)
                if m and m[1] in clean['stores']: paths[m[1]]=m[2]
            if paths.keys()!=clean['stores'].keys(): raise ValueError('missing observed path')
            clean['doctor'].append({**observed,'seededDatabaseFingerprints':paths})
        if not clean['doctor']: raise ValueError('no observed Doctor interval')
    else:
        status=(folder/'recorded-run.stdout').read_bytes(); status=json.loads(status[status.index(b'{'):]); selected=next(s for s in status['packageReleases'] if s.get('selected'))
        clean['activation']={'kind':'resident','selected':selected['selected'] is True,'leased':selected['leased'] is True,'atRunningRoot':selected['path']==status['update']['root']}
        if not all(clean['activation'][k] for k in ('selected','leased','atRunningRoot')): raise ValueError('missing lease')
    print('VERIFIED_PR200869='+json.dumps(clean,ensure_ascii=True,sort_keys=True))
PY
[[ $(wc -l <"$w/validated-markers") -eq 2 ]]; cat "$w/validated-markers"
