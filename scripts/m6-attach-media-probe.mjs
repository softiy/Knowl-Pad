#!/usr/bin/env node
// FR-ATTACH-07/08 real WebView reading-view probe: ![[a.pdf]] ![[a.wav]] ![[a.mp4]] produce local embed elements/controls.
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net'; import os from 'node:os'; import path from 'node:path'; import { DatabaseSync } from 'node:sqlite';
const argv=process.argv.slice(2); const arg=(k,d)=>{const i=argv.indexOf(k);return i>=0?argv[i+1]:d}; const exe=path.resolve(arg('--exe','target/debug/knowl-pad.exe')); const jsonOut=arg('--json','');
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms)); const ps=(c)=>execFileSync('powershell',['-NoProfile','-NonInteractive','-Command',c],{encoding:'utf8'}).trim();
if(ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count")!=='0'){console.error('knowl-pad already running');process.exit(2)}
let root='',child=null,ws=null;
try{ root=mkdtempSync(path.join(os.tmpdir(),'kp-m6-media-')); const appExe=path.join(root,'kp-media-app.exe'); copyFileSync(exe,appExe);
  const config=path.join(root,'config'),vault=path.join(root,'vault'); mkdirSync(config,{recursive:true}); mkdirSync(vault,{recursive:true});
  writeFileSync(path.join(vault,'media.md'),'# Media\n\nPDF: ![[a.pdf]]\n\nAudio: ![[a.wav]]\n\nVideo: ![[a.mp4]]\n');
  writeFileSync(path.join(vault,'a.pdf'),Buffer.from('%PDF-1.4\n%%EOF\n'));
  const wav=Buffer.alloc(1044); wav.write('RIFF',0); wav.writeUInt32LE(1036,4); wav.write('WAVEfmt ',8); wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(8000,24); wav.writeUInt32LE(8000,28); wav.writeUInt16LE(1,32); wav.writeUInt16LE(8,34); wav.write('data',36); wav.writeUInt32LE(1000,40); writeFileSync(path.join(vault,'a.wav'),wav);
  writeFileSync(path.join(vault,'a.mp4'),Buffer.alloc(64));
  const db=new DatabaseSync(path.join(config,'global.db')); db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version','1'); db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault,'m6-media-vault',Date.now(),'trusted'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened','1'); db.close();
  const port=await new Promise((resolve,reject)=>{const srv=createServer();srv.once('error',reject);srv.listen(0,'127.0.0.1',()=>{const p=srv.address().port;srv.close(()=>resolve(p))})});
  child=spawn(appExe,[],{env:{...process.env,KP_CONFIG_DIR:config,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port} --remote-allow-origins=*`},stdio:'ignore'});
  const waitFor=async(fn,ms,label)=>{const t0=Date.now();while(Date.now()-t0<ms){try{const v=await fn();if(v)return v}catch{/* retry */}await sleep(200)}throw new Error('timeout: '+label)};
  const page=await waitFor(async()=>{const ls=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json();return ls.find(t=>t.type==='page'&&/tauri\.localhost/.test(t.url))||ls.find(t=>t.type==='page')},30000,'cdp page');
  ws=new WebSocket(page.webSocketDebuggerUrl);let seq=0;const pending=new Map();ws.onmessage=(e)=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};
  await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej}); const send=(method,params={})=>new Promise(res=>{const id=++seq;pending.set(id,res);ws.send(JSON.stringify({id,method,params}))});
  const ev=async(expression)=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.result?.exceptionDetails)throw new Error('page error: '+JSON.stringify(r.result.exceptionDetails));return r.result?.result?.value};
  await send('Runtime.enable'); await waitFor(async()=>await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`),30000,'workspace'); await sleep(4000);
  const opened=await ev(`(()=>{const r=[...document.querySelectorAll('.file-tree__row')].find((e)=>e.textContent.includes('media.md')); if(!r)return false; r.click(); return true})()`); if(!opened) throw new Error('media.md row not found');
  await waitFor(async()=>await ev(`!!document.querySelector('[data-testid="mode-read"]')`),5000,'mode button'); await ev(`document.querySelector('[data-testid="mode-read"]').click()`);
  await waitFor(async()=>await ev(`document.querySelectorAll('audio').length>0||document.querySelectorAll('video').length>0||!!document.querySelector('[data-kp-embed-pdf]')`),10000,'media elements'); await sleep(1200);
  const dom=JSON.parse(await ev(`JSON.stringify({audio:[...document.querySelectorAll('audio')].map((a)=>({controls:a.controls,src:a.getAttribute('src')??'',readyState:a.readyState})),video:[...document.querySelectorAll('video')].map((v)=>({controls:v.controls,src:v.getAttribute('src')??''})),pdf:[...document.querySelectorAll('[data-kp-embed-pdf]')].map((e)=>({text:e.textContent,src:e.getAttribute('data-kp-embed-pdf')}))})`));
  const pdfClicked=await ev(`(()=>{const e=document.querySelector('[data-kp-embed-pdf]'); if(!e)return false; e.click(); return true})()`); await sleep(800);
  const pdfAfter=JSON.parse(await ev(`JSON.stringify({attachmentError:document.querySelector('[data-testid="attachment-error"]')?.textContent??'',stillDoc:!!document.querySelector('[data-kp-embed-pdf]')})`));
  const report={date:new Date().toISOString(),dom,pdfClicked,pdfAfter}; console.log(JSON.stringify(report,null,2)); if(jsonOut)writeFileSync(path.resolve(jsonOut),JSON.stringify(report,null,2)+'\n');
}catch(err){console.error('PROBE_FAILED: '+(err instanceof Error?err.message:String(err)));process.exitCode=1}finally{try{ws?.close()}catch{/* closed */} if(child?.pid){try{execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'})}catch{/* exited */}} if(root)console.error('isolated root: '+root)}
