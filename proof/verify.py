#!/usr/bin/env python3
"""Read-only validator. Run against a fresh pair of repository published-driver cells."""
import hashlib, json, re, sys
from pathlib import Path
from urllib.parse import urlsplit

C = '60c74570dbbfdc5f46dbca9aae25401cc2ef51b4'
L, O = '2026.12.3', '2026.11.7'
RELEASE = {
    L: ('c690870c055d6fa0c7b421b5e95ed207b2f79704', '2026.12.3-release-c690870c055d-2026-12-04T23-47-49.907Z', 'sha512-ZEgIm5BgB2z74hJq8xYgOIGgSZLf3mn6nN1rcnNC4nu9nfxQKkO6njgT/zFBiLJ0Ancww/bB/rumvY7nN3DTgA=='),
    O: ('e31bbf056de321127988ec5c1a36ff1b59297de0', '2026.11.7-release-e31bbf056de3-2026-11-22T21-24-28.002Z', 'sha512-6x49d02jEj8jjQAEkSZpyX8BCNnJLLCV3IHUTxQuN+OEJepo7RODk8JHURivefy+WZMqzvsyp+p8DlZUQnub6w==')}
ROOT = '/home/appuser/.openclaw/'
PATHS = {ROOT+'state/openclaw.sqlite', *(ROOT+'agents/'+a+'/agent/openclaw-agent.sqlite' for a in ('main','second'))}
HEX = '[0-9a-f]{64}'

def check(yes, msg):
    if not yes: raise ValueError(msg)

def read(p):
    check(p.is_file() and not p.is_symlink(), f'missing or linked: {p}')
    text = p.read_text()
    if p.suffix == '.stdout': text = text[text.index('{'):]  # same CLI prefix as repository reader
    return json.loads(text)

def steps(raw): return [s for s in raw if s.get('name', s.get('step')) == 'database migration writes']

def bridge(raw):
    bound=[]
    for s in steps(raw):
        check(s.get('command')=='record Doctor database write fingerprints' and s.get('exitCode') == 0 and not s.get('warnings'), 'refused or incomplete legacy receipt')
        diag = s['diagnostics']; db = {}; interval=[]; inventory=[]
        for line in diag:
            if line.startswith('Database write fingerprint: '):
                m = re.fullmatch(r'Database write fingerprint: (/.+); ('+HEX+'|absent)',line)
                check(m and m[1] not in db, 'invalid/duplicate DB fingerprint'); db[m[1]] = None if m[2]=='absent' else m[2]
            elif line.startswith('Doctor interval '):
                m=re.fullmatch(r'Doctor interval (.+?); backup (/.+?); from SHA-256 ('+HEX+') to SHA-256 ('+HEX+r')\.',line)
                check(m,'bad interval'); interval.append(m.groups())
            elif line.startswith('Post-migration write inventory: '):
                m=re.fullmatch(r'Post-migration write inventory: (\d+) databases; SHA-256 ('+HEX+r')\. Snapshots: (/.+)\.',line)
                check(m,'bad inventory'); inventory.append(m.groups())
            else: check(False,'unexpected receipt diagnostic: '+line)
        check(len(interval)==len(inventory)==1 and PATHS <= db.keys() and all(db[k] for k in PATHS), 'missing seeded paths, interval, or inventory')
        name,backup,pre,post=interval[0]; count,aggregate,location=inventory[0]
        encoded=json.dumps(sorted(db.items()),ensure_ascii=False,separators=(',',':')).encode()
        check(backup==location and int(count)==len(db) and post==aggregate==hashlib.sha256(encoded).hexdigest(), 'receipt aggregate does not bind observed paths')
        bound.append({'interval':name,'from':pre,'to':post,'paths':len(db)})
    check(bound,'missing released-parent Doctor receipt'); return bound

def bridge_run(raw):
    bound=bridge(raw)
    # 11.7 records doctorArgv and actual child exit; ordinary CLI doctor has different argv.
    successful={s.get('name') for s in raw if s.get('exitCode')==0 and
                re.search(r'(?:^|/)(?:dist/infra/)?update-migrated-finalize\.worker\.js\s+--doctor(?:\s|$)', s.get('command',''))}
    check('openclaw doctor' in successful and any(b['interval']=='openclaw doctor' for b in bound),'no accepted receipt paired to an executed candidate --doctor command')
    return bound

def records(directory, name):
    arr=read(directory/(name+'.json')); mapped={v['path']:v for v in arr}
    check(len(arr)==3 and mapped.keys()==PATHS, name+': expected exactly one shared and two agent stores')
    for p,v in mapped.items():
        ck=lambda ok,msg: check(ok, name+': '+p+': '+msg)
        ck(re.fullmatch(HEX,v['logicalSha256']) and v['integrity']=='ok' and v['foreignKeyFailures']==[],'integrity')
        ck(v['discarded']==[] and v['deletedIdsAbsent']==[42] and len(v['values'])==1 and v['values'][0]['id']==41 and v['values'][0]['value']=='published update keeps π \0 雪','retained/deleted payloads')
        if p.endswith('openclaw-agent.sqlite'):
            agent=p.split('/agents/')[1].split('/')[0]; key='agent:'+agent+':reclamation'; sess='published-driver-reclamation'
            ck(v['agentId']==agent and v['role']=='agent' and v['sessions']==[{'session_key':key,'current_session_id':sess,'session_id':sess}],'session identity')
            ck([r['seq'] for r in v['transcript']]==[0,7] and json.loads(v['transcript'][1]['event'])['id']=='reclamation-kept','transcript')
            ck(v['importedSession']['sessionId']=='published-driver-bootstrap' and len(v['importedSession']['transcript'])==1,'imported history')
            ck(len(v['matches'])==1 and v['indexedRows']==v['matches'],'search row')
            match=v['matches'][0]; ck(match['text']=='saffronquasar 雪' and match['session_id']==sess and match['message_id']=='reclamation-kept','search identity')
            ck(v['rowMap']==[{k:match[k] for k in ('rowid','session_id','message_id')}],'FTS row map')
        else: ck(v['role']=='global' and any(r['launch_id']=='published-driver-node-launch' for r in v['nodeLaunches']),'shared launch')
    return mapped

def serving(ready,probe):
    url=urlsplit(ready['url']); check(ready['status']==200 and url.scheme=='http' and url.hostname=='127.0.0.1' and url.port and url.path=='/readyz','invalid ready endpoint')
    ident='ws://127.0.0.1:'+str(url.port); found=[t for t in probe['targets'] if t.get('url')==ident]
    check(len(found)==1 and found[0].get('connect',{}).get('ok') is True, 'missing/duplicate explicit live gateway probe'); return ident,found[0]['server']

def cell(out,v,candidate):
    d=out/v; j=lambda n: read(d/(n+'.json')); o=lambda n: read(d/(n+'.stdout'))
    check((d/'cell.exit').read_text()=='0\n','cell did not complete successfully')
    check(not any((d/n).exists() for n in ['failure.json','retained-runtime.json','restore-driver-exit.json','candidate-relabel.json']),'failure, stale driver cache, relabel, or unjoined service')
    for cmd in ['install-driver','seed-state','install-service','before-ready','running-before','update','recorded-run','after-ready','running-version','durable-before','durable-after','stop-service']:
        ex=j(cmd+'-exit'); check(ex['exitCode']==ex['status']==0 and ex['processTreeState']=='terminated' and ex.get('signal') is None and ex.get('receivedSignal') is None and not ex.get('error'),cmd+' did not complete')
    i=j('inputs'); s=j('summary'); before=j('baseline-serving-identity'); pub=i['driverBuild']; commit,bid,_=RELEASE[v]
    check(i['driverVersion']==s['driverVersion']==v and pub['commit']==commit and pub['version']==v and pub['buildId']==bid,'registry release identity mismatch')
    endpoint,pre_serv=serving(j('before-ready'),o('running-before')); after_endpoint,post_serv=serving(j('after-ready'),o('running-version'))
    check(endpoint==after_endpoint and before['installed']==pub and before['serving']==pre_serv and pre_serv['version']==v,'wrong baseline serving')
    if before['serving'].get('buildId') is not None or v==L: check(before['serving'].get('buildId')==bid,'baseline serving build mismatch')
    check(candidate==s['candidate']==i['candidate']==o('update-target')==o('candidate-build') and candidate['commit']==C and candidate['version']==L and candidate['buildId'] and candidate['buildId']!=bid,'candidate changed or equals release')
    check(s['readyz']==j('before-ready')['status']==j('after-ready')['status']==200 and s['runningVersion']==L,'readiness or reported version mismatch')
    check(post_serv['version']==L and post_serv['buildId']==candidate['buildId'],'post-restart serving identity differs from packed candidate')
    update=o('update'); status=o('recorded-run'); last=status['lastRun']; modern=v==L; run=update if modern else update['run']
    check(s['phase']==last['phase']=='finished' and last['status']=='succeeded' and s['runId']==last['runId']==run['runId'] and s['runId'] and update['after']['version']==candidate['version'] and update['status']==('succeeded' if modern else 'ok'),'not the successful first hop')
    check(not s['followUps'] and not status.get('activeRun'),'unexpected follow-up/active run')
    ro=(last.get('verification') or {}).get('rollbackOutcome'); check(ro is None or ro.get('status') in ['not-needed','not-attempted'],'rollback observed or unknown')
    rows=[records(d,n) for n in ['sqlite-seeded','sqlite-before-update','sqlite-after-update','sqlite-after-stop','sqlite-after-repeat']]
    for path in PATHS:
        baseline=rows[0][path]; settled=rows[3][path]
        check([r[path]['mode'] for r in rows]==[0,0,2,2,2] and baseline['freePages']>800 and settled['freePages']<baseline['freePages'] and settled['fileBytes']+settled['walBytes']<baseline['fileBytes']+baseline['walBytes'],'reclamation not demonstrated: '+path)
        for obs in rows[1:]:
            actual=obs[path]
            for k in ['values','logicalSha256','transcript','sessions','importedSession','nodeLaunches','discarded']:
                check(baseline.get(k)==actual.get(k),'changed '+path+' '+k)
    created=o('durable-create'); pre=o('durable-before'); post=o('durable-after'); key=created['sessionId']; check(key and key==pre['sessionId']==post['sessionId'],'gateway session id changed')
    marker=set(re.findall(r'published-driver-durable-[0-9a-f-]{36}',json.dumps(pre['messages']))); check(len(marker)==1 and next(iter(marker)) in json.dumps(post['messages']),'durable message lost')
    if modern:
        selected=[r for r in status['packageReleases'] if r.get('selected')]; check(len(selected)==1 and selected[0].get('leased') is True and selected[0]['path']==status['update']['root'],'resident release is not uniquely selected and leased at serving root')
        vr=last['verification']; check(all(vr.get(k) is True for k in ['booted','serviceRunning','coreReady','versionMatch']) and vr['runningBuildId']==candidate['buildId'] and vr['runningVersion']==L,'modern resident activation missing')
        check(not steps(last['steps']),'unexpected legacy receipt on modern path')
        receipt='resident activation; not a legacy bridge test'
    else:
        receipt=bridge_run(update['steps'])
    return {'driver':v,'candidate':candidate['buildId'],'runId':s['runId'],'readyz':200,'stores':{p:rows[-1][p]['logicalSha256'] for p in sorted(PATHS)},'rollbackOutcome':ro,'baselineServingVerification':before['verification'],'receipt':receipt}

def registry(out):
    import urllib.request as u
    for tag,v in [('latest',L),(O,O)]:
        with u.urlopen('https://registry.npmjs.org/openclaw/'+tag,timeout=20) as res: m=json.load(res)
        tar='https://registry.npmjs.org/openclaw/-/openclaw-'+v+'.tgz'; sri=RELEASE[v][2]
        check(m['version']==v and m['dist']['tarball']==tar and m['dist']['integrity']==sri,'registry drift: requalify '+tag)
        (out/('registry-'+v+'.json')).write_text(json.dumps({'tag':tag,'version':v,'tarball':tar,'integrity':sri})+'\n')

def main():
    out=Path(sys.argv[2]); mode=sys.argv[1]
    if mode=='registry': registry(out); return
    check(mode=='verify','unknown mode'); candidate=read(out/'candidate-build.json')
    tag={L:'latest',O:O}
    for v in RELEASE:
        meta=read(out/('registry-'+v+'.json')); check(meta=={'tag':tag[v],'version':v,'tarball':f'https://registry.npmjs.org/openclaw/-/openclaw-{v}.tgz','integrity':RELEASE[v][2]},'unqualified registry input')
    results=[cell(out,v,candidate) for v in (L,O)]
    check(results[0]['runId']!=results[1]['runId'],'duplicate run id'); print(json.dumps(results,indent=2,ensure_ascii=False))
if __name__=='__main__': main()
