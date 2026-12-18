#!/usr/bin/env node
// AC-GRAPH-02 ghost-node real WebView probe: show dangling -> tap ghost -> existing create-note dialog appears with prefilled name.
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net'; import os from 'node:os'; import path from 'node:path'; import { DatabaseSync } from 'node:sqlite';
const argv=process.argv.slice(2); const arg=(k,d)=>{const i=argv.indexOf(k);return i>=0?argv[i+1]:d}; const exe=path.resolve(arg('--exe','target/debug/knowl-pad.exe')); const jsonOut=arg('--json','');
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms)); const ps=(c)=>execFileSync('powershell',['-NoProfile','-NonInteractive','-Command',c],{encoding:'utf8'}).trim();
if(ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count")!=='0'){console.error('knowl-pad already running');process.exit(2)}
let root='',child=null,ws=null;
try{ root=mkdtempSync(path.join(os.tmpdir(),'kp-m6-ghost-')); const appExe=path.join(root,'kp-ghost-app.exe'); copyFileSync(exe,appExe);
  const config=path.join(root,'config'),vault=path.join(root,'vault'); mkdirSync(config,{recursive:true}); mkdirSync(vault,{recursive:true});
  writeFileSync(path.join(vault,'home.md'),'# Home\n\n[[missing]]\n');
  const db=new DatabaseSync(path.join(config,'global.db')); db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version','1'); db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault,'m6-ghost-vault',Date.now(),'trusted'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened','1'); db.close();
  const port=await new Promise((resolve,reject)=>{const srv=createServer();srv.once('error',reject);srv.listen(0,'127.0.0.1',()=>{const p=srv.address().port;srv.close(()=>resolve(p))})});
  child=spawn(appExe,[],{env:{...process.env,KP_CONFIG_DIR:config,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port} --remote-allow-origins=*`},stdio:'ignore'});
  const waitFor=async(fn,ms,label)=>{const t0=Date.now();while(Date.now()-t0<ms){try{const v=await fn();if(v)return v}catch{/* retry */}await sleep(200)}throw new Error('timeout: '+label)};
  const page=await waitFor(async()=>{const ls=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json();return ls.find(t=>t.type==='page'&&/tauri\.localhost/.test(t.url))||ls.find(t=>t.type==='page')},30000,'cdp page');
  ws=new WebSocket(page.webSocketDebuggerUrl);let seq=0;const pending=new Map();ws.onmessage=(e)=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};
  await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej}); const send=(method,params={})=>new Promise(res=>{const id=++seq;pending.set(id,res);ws.send(JSON.stringify({id,method,params}))});
  const ev=async(expression)=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.result?.exceptionDetails)throw new Error('page error: '+JSON.stringify(r.result.exceptionDetails));return r.result?.result?.value};
  await send('Runtime.enable'); await waitFor(async()=>await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`),30000,'workspace'); await sleep(5000);
  await ev(`document.querySelector('[data-testid="ribbon-graph"]').click()`); await waitFor(async()=>await ev(`!!document.querySelector('[data-testid="graph-stats"]')`),10000,'graph stats');
  const before=await ev(`document.querySelector('[data-testid="graph-stats"]')?.textContent??''`);
  await ev(`(()=>{window.__rafCount=0;const o=window.requestAnimationFrame;window.requestAnimationFrame=function(cb){window.__rafCount++;return o.call(window,cb)};return true})()`);
  await sleep(1000); const rafCountIdle=await ev(`window.__rafCount`);
  await ev(`document.querySelector('[data-testid="graph-canvas"]')?._cyreg?.cy.stopAnimationLoop()`);
  await ev(`window.__rafCount=0`); await sleep(1000); const rafCountAfterStop=await ev(`window.__rafCount`);
  await ev(`document.querySelector('[data-testid="graph-show-dangling"]').click()`); await ev(`document.querySelector('[data-testid="graph-apply-filters"]').click()`);
  await waitFor(async()=>await ev(`(document.querySelector('[data-testid="graph-stats"]')?.textContent??'').includes('节点 2')`),10000,'ghost stats');
  const ghost=JSON.parse(await ev(`(()=>{ const cy=document.querySelector('[data-testid="graph-canvas"]')?._cyreg?.cy; if(!cy) return 'null'; const g=cy.nodes().filter((n)=>n.data('kind')==='ghost'); if(g.length!==1) return JSON.stringify({n:g.length}); window.__ghostId=g[0].id(); g[0].emit('tap'); return JSON.stringify({n:g.length,label:g[0].data('label')}); })()`));
  await waitFor(async()=>await ev(`!!document.querySelector('[data-testid="fileops-dialog"]')`),5000,'create dialog');
  const name=await ev(`document.querySelector('[data-testid="fileops-name"]')?.value??''`);
  const dialog=await ev(`document.querySelector('[data-testid="fileops-dialog"]')?.innerText??''`);
  const report={date:new Date().toISOString(),statsBefore:before,rafCountIdle,rafCountAfterStop,statsAfterGhost:await ev(`document.querySelector('[data-testid="graph-stats"]')?.textContent??''`),ghost,fileopsName:name,dialogHasCreate:/新建|create|missing/i.test(dialog)};
  console.log(JSON.stringify(report,null,2)); if(jsonOut)writeFileSync(path.resolve(jsonOut),JSON.stringify(report,null,2)+'\n');
}catch(err){console.error('PROBE_FAILED: '+(err instanceof Error?err.message:String(err)));process.exitCode=1}finally{try{ws?.close()}catch{/* closed */} if(child?.pid){try{execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'})}catch{/* exited */}} if(root)console.error('isolated root: '+root)}
