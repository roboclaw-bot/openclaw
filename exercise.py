import os, sys, re, time, pathlib, subprocess, itertools, xml.etree.ElementTree as ET
stage, target = sys.argv[1:]
out = pathlib.Path(target)
seq = itertools.count()
app = 'ai.openclaw.app.debug'
last_xml=None
steps=itertools.count()
def adb(*args):
    return subprocess.check_output(['adb','-s','emulator-5556',*args],timeout=24)
def sh(*args):
    return adb('shell',*args).decode().strip()
def capture(name):
    data = adb('exec-out','screencap','-p')
    assert data[1:4] == b'PNG'
    (out / (stage+'-'+name+'.png')).write_bytes(data)
    if last_xml is not None: (out / (stage+'-'+name+'.xml')).write_bytes(last_xml)
    print(stage,name,flush=True)
def observe():
    global last_xml
    file = 'state-'+stage+'-'+str(next(seq))+'.xml'
    remote = '/data/local/tmp/'+file
    sh('uiautomator','dump',remote)
    data = adb('exec-out','cat',remote)
    nodes = list(ET.fromstring(data).iter('node'))
    assert nodes
    (out / file).write_bytes(data)
    last_xml=data
    return nodes
def label(n):
    return re.sub(r'[\u200b-\u200f\u202a-\u202e\u2066-\u2069]','',(n.get('text') or '')+' '+(n.get('content-desc') or ''))
def find(nodes, pattern):
    return next((n for n in nodes if re.search(pattern,label(n).strip(),re.I)),None)
def wait(pattern,attempts=6):
    for _ in range(attempts):
        try:
            nodes=observe()
        except (subprocess.CalledProcessError,ET.ParseError,AssertionError):
            continue
        item=find(nodes,pattern)
        if item is not None: return nodes,item
        time.sleep(.5)
    capture('missing-'+str(next(steps)))
    raise RuntimeError('Missing '+pattern)
def tap(node):
    x,y,a,b=map(int,re.findall(r'[0-9]+',node.get('bounds')))
    assert a>x and b>y
    sh('input','tap',str((a+x)//2),str((y+b)//2))
    time.sleep(.6)
def click(pattern): tap(wait(pattern)[1])
def filename(nodes,name):
    return find(nodes,r'(?<![a-zA-Z0-9])'+re.escape(name)+r'(?![a-zA-Z0-9])')
def picker():
    step=str(next(steps))
    click('^Add attachment$')
    menu,files=wait('^Files$')
    if step=='0': capture('menu')
    tap(files)
    nodes,item=wait('^Recent$|^Downloads$|^Menu$|^Show roots$|Budget[.]csv|Notes[.]md|Agenda[.]pdf|Sample[.]json')
    assert any('documentsui' in n.get('package','') for n in nodes)
    if step=='0': capture('picker-entry')
    if filename(nodes,'Agenda.pdf') is not None and filename(nodes,'Budget.csv') is not None:
        return nodes
    if find(nodes,'^Downloads$') is None:
        menu=find(nodes,'Show roots|Show navigation|Open navigation|Show drawer|Navigate up')
        if menu is not None: tap(menu)
        else: sh('input','swipe','1','500','700','500','350')
    click('^Downloads$')
    time.sleep(.7)
    nodes,doc=wait('Budget[.]csv|Notes[.]md|Sample[.]json|Agenda[.]pdf')
    assert any('documentsui' in n.get('package','') for n in nodes)
    return nodes
def choose(nodes,name):
    node=filename(nodes,name)
    assert node is not None and node.get('enabled')=='true',name
    tap(node)
    return wait('^Add attachment$')[0]
def check_draft(nodes,expected=('Agenda.pdf',)):
    editors=[n.get('text') for n in nodes if n.get('class')=='android.widget.EditText' and n.get('package')==app]
    assert editors==['Quarterly report'],editors
    chips=[n.get('text') for n in nodes if n.get('package')==app and re.fullmatch(r'.+[.](?:csv|pdf|json|txt)',n.get('text',''),re.I)]
    assert sorted(chips)==sorted(expected),(chips,expected)
    assert sum(n.get('content-desc')=='Remove attachment' for n in nodes)==len(expected)
warning='Unsupported file type|Could not stage an attachment|could not be added|not supported|omitted|failed to stage|could not be staged'
def clear_warning():
    click('^Dismiss attachment warning$')
    nodes,_=wait('^Add attachment$')
    check_draft(nodes)
    assert find(nodes,warning+'|Dismiss attachment warning') is None
def unhandled(typ,err,tb):
    try:
        observe()
    except Exception: pass
    try: capture('failed-step')
    except Exception: pass
    sys.__excepthook__(typ,err,tb)
sys.excepthook=unhandled

def send(mode):
    sh('am','start','-W','-n','test.example.documents/.Send','--es','mode',mode)
    time.sleep(1)

def start():
    sh('am','force-stop',app)
    sh('am','start','-W','-n',app+'/ai.openclaw.app.MainActivity','--ez','openclaw.screenshotMode','true','--es','openclaw.screenshotScene','chat')
    nodes,_=wait('^Add attachment$',15)
    def editor(ns): return next(n for n in ns if n.get('class')=='android.widget.EditText')
    def bottom(ns): return int(re.findall('[0-9]+',editor(ns).get('bounds'))[-1])
    tap(editor(nodes))
    sh('input','text','Quarterly%sreport')
    typed,_=wait('Quarterly')
    if bottom(typed)<bottom(nodes)-100:
        sh('input','keyevent','4')
        time.sleep(.7)
    check_draft(wait('Quarterly')[0],())

def routes():
    aliases=['text/comma-separated-values','text/x-csv','text/x-markdown']
    for mime in aliases+['text/csv','text/markdown','application/json','text/plain']:
        result=sh('cmd','package','query-activities','--components','--user','0','-a','android.intent.action.SEND_MULTIPLE','-c','android.intent.category.DEFAULT','-t',mime,'-p',app)
        match=result in (app+'/ai.openclaw.app.MainActivity',app+'/.MainActivity')
        want=mime in ['text/csv','text/markdown'] or (stage=='after' and mime in aliases)
        print(stage,mime,repr(result),match,flush=True)
        if want: assert match,(mime,result)
        else: assert result=='No activities found',(mime,result)

def share_flow():
    start()
    send('agenda')
    check_draft(wait('Agenda[.]pdf')[0])
    capture('initial')
    send('mixed')
    nodes,_=wait(warning)
    check_draft(nodes)
    capture('mixed')
    if stage=='after':
        assert find(nodes,'Unsupported file type') is not None
        assert find(nodes,'Other attachments could not be added') is not None
        assert find(nodes,'CSV, or Markdown') is not None
    clear_warning()
    capture('dismissed')
    send('csv')
    nodes,_=wait('Share reports|OpenClaw|Sharing|Share with|Quick Share|Share to|No apps|Nearby|CSV|Files')
    time.sleep(1)
    nodes=observe()
    def choice(ns):
        return next((n for n in ns if re.match('^OpenClaw',label(n).strip(),re.I) and n.get('package')!=app),None)
    if not any('intentresolver' in n.get('package','') or n.get('package','')=='android' for n in nodes):
        raise AssertionError('System chooser not open')
    capture('chooser')
    for page in range(7):
        entry=choice(nodes)
        if stage=='after' and entry is not None: break
        assert entry is None,'Unexpected baseline handler'
        if find(nodes,'No apps|No application|No compatible apps') is not None: break
        prior=[(label(n),n.get('bounds')) for n in nodes]
        sh('input','swipe','480','1880','480','400','500')
        time.sleep(.8)
        nodes=observe()
        assert any('intentresolver' in n.get('package','') or n.get('package','')=='android' for n in nodes)
        capture('chooser-'+str(page))
        if prior==[(label(n),n.get('bounds')) for n in nodes]: break
    else: raise AssertionError('Chooser end not reached')
    if stage=='before':
        assert choice(nodes) is None
        return
    assert entry is not None,'OpenClaw missing from chooser'
    tap(entry)
    nodes,_=wait('East[.]csv|West[.]csv')
    capture('recovered')
    check_draft(nodes,('Agenda.pdf','East.csv','West.csv'))
    assert find(nodes,warning+'|Dismiss attachment warning') is None

def picker_flow():
    start()
    files=picker()
    capture('files')
    for name in ['Budget.csv','Sample.json','Agenda.pdf']:
        item=filename(files,name)
        print(stage,name,'absent' if item is None else item.get('enabled'),flush=True)
    if stage=='before':
        node=filename(files,'Sample.json')
        assert node is None or node.get('enabled')!='true'
        sh('input','keyevent','4')
        wait('Quarterly')
        capture('cancelled')
        return
    for name in ['Budget.csv','Sample.json','Agenda.pdf']:
        assert filename(files,name) is not None and filename(files,name).get('enabled')=='true',name
    sh('input','keyevent','4')
    wait('Quarterly')
    choose(picker(),'Agenda.pdf')
    check_draft(wait('Agenda[.]pdf')[0])
    choose(picker(),'Sample.json')
    check_draft(wait('Unsupported file type')[0])
    capture('rejected')
    clear_warning()
    choose(picker(),'Budget.csv')
    nodes,_=wait('Budget[.]csv')
    check_draft(nodes,('Agenda.pdf','Budget.csv'))
    assert find(nodes,warning+'|Dismiss attachment warning') is None
    capture('picker-recovered')

import traceback
failed=[]
for check in [routes,share_flow,picker_flow]:
    try:
        if check!=routes:
            assert 'Success' in sh('pm','clear',app)
        check()
        print(stage,check.__name__,'PASS',flush=True)
    except Exception:
        traceback.print_exc()
        failed.append(check.__name__)
        try:
            ns=observe()
            capture(check.__name__+'-error')
            print([label(n)[:90] for n in ns if label(n).strip()][-32:],flush=True)
        except Exception: pass
if failed: raise SystemExit('Failed: '+str(failed))
