"""Installed OpenCode TUI check with an isolated local fixture; no cloud model calls."""
import os,pty,subprocess,select,time,threading,json,tempfile,fcntl,termios,struct,re,sqlite3
from pathlib import Path
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from testing.terminal_screen import screen

root=Path(tempfile.mkdtemp(prefix='opencode-native-thinking-',dir='/private/tmp'))
plugin=Path(__file__).resolve().parents[1]/'integrations/opencode-v1/local-gateway-native-reasoning.mjs'
summary='Check the available fixture options.' if os.environ.get('NATIVE_THOUGHT_CASE')=='summary' else ''
phase={'calls':0,'answered':0}
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  self.rfile.read(int(self.headers.get('Content-Length','0')));phase['calls']+=1
  time.sleep(3)
  try:
   self.send_response(200);self.send_header('Content-Type','text/event-stream');self.end_headers()
   def emit(delta,finish=None):
    self.wfile.write(('data: '+json.dumps({'id':'fixture','object':'chat.completion.chunk','model':'fixture','choices':[{'index':0,'delta':delta,'finish_reason':finish}]})+'\n\n').encode());self.wfile.flush()
   if summary:emit({'reasoning_content':summary});time.sleep(1)
   emit({'role':'assistant','content':'READY'});emit({},'stop')
   self.wfile.write(b'data: [DONE]\n\n');self.wfile.flush();phase['answered']+=1
  except (BrokenPipeError,ConnectionResetError):pass
server=ThreadingHTTPServer(('127.0.0.1',0),Handler);threading.Thread(target=server.serve_forever,daemon=True).start()
config={'provider':{'local-gateway':{'npm':'@ai-sdk/openai-compatible','options':{'baseURL':f'http://127.0.0.1:{server.server_port}/v1','apiKey':'owned-fixture'},'models':{'fixture':{'name':'Fixture','reasoning':True,'interleaved':{'field':'reasoning_content'},'limit':{'context':32000,'output':2048}}}}},'model':'local-gateway/fixture','small_model':'local-gateway/fixture','permission':{'*':'deny'},'plugin':[plugin.as_uri()]}
env={'PATH':os.environ['PATH'],'TMPDIR':'/private/tmp','LANG':'en_US.UTF-8','TERM':'xterm-256color','COLORTERM':'truecolor','XDG_CONFIG_HOME':str(root/'config'),'XDG_DATA_HOME':str(root/'data'),'XDG_CACHE_HOME':str(root/'cache'),'XDG_STATE_HOME':str(root/'state'),'OPENCODE_TEST_HOME':str(root/'home'),'OPENCODE_CONFIG_CONTENT':json.dumps(config),'OPENCODE_DISABLE_AUTOUPDATE':'true'}
master,slave=pty.openpty();fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',35,130,0,0))
child=subprocess.Popen(['opencode','--prompt','Reply READY only'],cwd=root,env=env,stdin=slave,stdout=slave,stderr=slave,start_new_session=True);os.close(slave)
raw=b'';deadline=time.monotonic()+35;answer_at=None;waiting_screen=None
try:
 while time.monotonic()<deadline:
  if select.select([master],[],[],0.1)[0]:
   try:chunk=os.read(master,65536)
   except OSError:break
   if not chunk:break
   raw+=chunk
   if b'\x1b[6n' in chunk:os.write(master,b'\x1b[1;1R')
   if b'\x1b[c' in chunk:os.write(master,b'\x1b[?1;2c')
   if waiting_screen is None and b'Thinking' in raw:
    current=screen(raw)
    if 'Thinking' in current:waiting_screen=current
  if phase['answered']>=2 and answer_at is None:answer_at=time.monotonic()
  if answer_at and time.monotonic()-answer_at>1.5:break
finally:
 child.terminate()
 try:child.wait(timeout=4)
 except subprocess.TimeoutExpired:child.kill();child.wait()
 os.close(master);server.shutdown()
(root/'terminal.raw').write_bytes(raw)
final=screen(raw);(root/'waiting.txt').write_text(waiting_screen or '');(root/'completed.txt').write_text(final)
plain=re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]','',raw.decode('utf8','replace'))
c=sqlite3.connect('file:'+str(root/'data/opencode/opencode.db')+'?mode=ro',uri=True)
parts=[json.loads(row[0]) for row in c.execute('select data from part')];c.close()
assert waiting_screen is not None,'Native Thinking marker not observed'
lines=waiting_screen.splitlines();prompt=next(i for i,line in enumerate(lines) if 'Reply READY only' in line);thinking=next(i for i,line in enumerate(lines) if 'Thinking' in line);composer=max(i for i,line in enumerate(lines) if 'Build' in line and 'Fixture' in line)
assert prompt<thinking<composer,'Marker is not between the question and composer'
assert 'Thinking' not in final,'Pending marker did not disappear'
assert [p['text'] for p in parts if p['type']=='text']==['Reply READY only','READY'],'Model text changed'
reasoning=[p for p in parts if p['type']=='reasoning']
assert not any(p.get('metadata',{}).get('localGatewayPending') for p in parts),'Pending part remained in conversation'
assert [p['text'] for p in reasoning]==([summary] if summary else []),'Real summary changed or fabricated'
frames=sorted(set(c for c in plain if c in '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'));assert len(frames)>=2,'Spinner not animated'
report={'passed':True,'case':'summary' if summary else 'no-summary','scope':'Installed OpenCode native TUI; isolated local fixture, no cloud inference','nativeThinkingBetweenQuestionAndComposer':True,'linePositions':{'question':prompt+1,'thinking':thinking+1,'composer':composer+1},'spinnerFramesSeen':frames,'removedAfterAnswer':True,'answerUnchanged':True,'realSummaryPreserved':bool(summary),'noSyntheticThoughtText':True,'noPendingPartsAfterCompletion':True,'fixtureCalls':phase['calls']}
print(json.dumps(report,ensure_ascii=False))
if os.environ.get('GATEWAY_SMOKE_REPORT'):Path(os.environ['GATEWAY_SMOKE_REPORT']).write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
