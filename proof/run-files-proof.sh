#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$(cd candidate && pwd)"
base="$(cd baseline && pwd)"
proof="$(cd proof && pwd)"
export BASE_DIR="$base"
export PROOF_OUT="$PWD/files-results"
export FILES_CPU_COUNT="$(python3 -c 'import os; print(len(os.sched_getaffinity(0)))')"
python3 - "$proof/proof/files-probe.json" "$root" <<'PY'
import ast, hashlib, json, os, pathlib, signal, subprocess, sys, time
source, root = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
files = json.loads(source.read_text())
assert set(files) == {'run.sh', 'probe.py', 'bind.mjs', 'wire.mjs', 'safety.mjs', 'controls.mjs'}
folder = root / '.openclaw/tmp/files-probe'
folder.mkdir(parents=True, exist_ok=False)
for name, content in files.items():
    if name.endswith('.py'):
        ast.parse(content)
    (folder / name).write_text(content)
receipt = {
    'candidate': 'a430db8fe557d748772d9fd2c93cba50fe2d352c',
    'baseline': 'e0d8acb041e36b4e7d6f18cbf8303e965d59abcc',
    'proofSha256': hashlib.sha256(source.read_bytes()).hexdigest(),
    'files': {k: hashlib.sha256(v.encode()).hexdigest() for k, v in files.items()},
    'cpuCount': int(os.environ['FILES_CPU_COUNT']),
    'active': [],
    'affinity': sorted(os.sched_getaffinity(0)),
    'admission': [],
}
def state():
    row = {'load': os.getloadavg(), 'monotonic': time.monotonic()}
    for kind in ('cpu', 'memory', 'io'):
        line = pathlib.Path('/proc/pressure', kind).read_text().splitlines()[0]
        row[kind] = float(line.split('avg10=')[1].split()[0])
    return row
out = pathlib.Path(os.environ['PROOF_OUT']) / 'runner.json'
def quiet(row, count):
    return row['cpu'] < 5 and row['memory'] < .5 and row['io'] < 5 and row['load'][0] / count < .05
def pressure(row, count):
    return row['cpu'] > 8 or row['memory'] >= .5 or row['io'] >= 5 or row['load'][0] / count > .08
def save():
    tmp = out.with_suffix('.part')
    tmp.write_text(json.dumps(receipt, allow_nan=False))
    tmp.replace(out)
count = receipt['cpuCount']
assert count == len(receipt['affinity']) > 0
save()
for name in files:
    if name.endswith('.mjs'):
        subprocess.run(['node', '--check', folder / name], check=True)
subprocess.run(['bash', '-n', folder / 'run.sh'], check=True)
start = json.loads((out.parent / 'setup.json').read_text())['start']
end = time.monotonic() + min(735, 1640 - (time.time() - start))
deadline = min(end - 180, time.monotonic() + 300)
while True:
    row = state()
    receipt['admission'].append(row)
    save()
    if time.monotonic() >= deadline:
        raise SystemExit('Quiet admission timeout')
    if quiet(row, count):
        break
    time.sleep(4)
child = subprocess.Popen(['bash', folder / 'run.sh', 'run'], cwd=root, start_new_session=True)
try:
    while True:
        row = state()
        receipt['active'].append(row)
        save()
        if pressure(row, count) or time.monotonic() >= end:
            receipt['stop'] = 'pressure' if pressure(row, count) else 'deadline'
            break
        if child.poll() is not None:
            break
        time.sleep(2)
finally:
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=12)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    receipt['exit'] = child.returncode
    save()
print(json.dumps({k:receipt[k] for k in ('stop','exit','cpuCount') if k in receipt}))
raise SystemExit(1 if 'stop' in receipt else child.returncode)
PY
