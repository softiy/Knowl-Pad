#!/usr/bin/env node
// AC-GRAPH-03 / AC-VAULT-05: real 20k-node vault default TooLarge UI + filter reduction probe.
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os'; import path from 'node:path'; import { DatabaseSync } from 'node:sqlite';
const argv=process.argv.slice(2); const arg=(k,d)=>{const i=argv.indexOf(k);return i>=0?argv[i+1]:d}; const exe=path.resolve(arg('--exe','target/debug/knowl-pad.exe')); const jsonOut=arg('--json','');
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms)); const ps=(c)=>execFileSync('powershell',['-NoProfile','-NonInteractive','-Command',c],{encoding:'utf8'}).trim();
if(ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count")!=='0'){console.error('knowl-pad already running');process.exit(2)}
let root='',child=null,ws=null;
try{
  root=mkdtempSync(path.join(os.tmpdir(),'kp-m6-toolarge-')); const appExe=path.join(root,'kp-toolarge-app.exe'); copyFileSync(exe,appExe);
  const config=path.join(root,'config'),vault=path.join(root,'vault'); mkdirSync(config,{recursive:true}); mkdirSync(vault,{recursive:true});
  const notes=20000;
  for(let i=0;i<notes;i+=1){const n=String(i).padStart(4,'0'); const n1=String((i+1)%notes).padStart(4,'0'); const n2=String((i+2)%notes).padStart(4,'0'); writeFileSync(path.join(vault,`n-${n}.md`),`# Note ${i}\n\n[[n-${n1}]] [[n-${n2}]]\n`)}
  const db=new DatabaseSync(path.join(config,'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version','1'); db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault,'m6-toolarge-vault',Date.now(),'trusted'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened','1'); db.close();
  const port=await new Promise((resolve,reject)=>{const srv=createServer();srv.once('error',reject);srv.listen(0,'127.0.0.1',()=>{const p=srv.address().port;srv.close(()=>resolve(p))})});
  child=spawn(appExe,[],{env:{...process.env,KP_CONFIG_DIR:config,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port} --remote-allow-origins=*`},stdio:'ignore'});
  const waitFor=async(fn,ms,label)=>{const t0=Date.now();while(Date.now()-t0<ms){try{const v=await fn();if(v)return v}catch{/*retry*/}await sleep(200)}throw new Error('timeout: '+label)};
  const page=await waitFor(async()=>{const ls=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json();return ls.find(t=>t.type==='page'&&/tauri\.localhost/.test(t.url))||ls.find(t=>t.type==='page')},30000,'cdp page');
  ws=new WebSocket(page.webSocketDebuggerUrl);let seq=0;const pending=new Map();ws.onmessage=(e)=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};
  await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej});
  const send=(method,params={})=>new Promise(res=>{const id=++seq;pending.set(id,res);ws.send(JSON.stringify({id,method,params}))});
  const ev=async(expression)=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.result?.exceptionDetails)throw new Error('page error: '+JSON.stringify(r.result.exceptionDetails));return r.result?.result?.value};
  await send('Runtime.enable'); await waitFor(async()=>await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`),30000,'workspace');
  await sleep(90000); // 20k first index + settle
  const t0=Date.now(); await ev(`document.querySelector('[data-testid="ribbon-graph"]').click()`);
  await waitFor(async()=>await ev(`!!document.querySelector('[data-testid="graph-too-large"]')`),15000,'too-large message');
  const tooText=await ev(`document.querySelector('[data-testid="graph-too-large"]')?.innerText??''`);
  const buttons=JSON.parse(await ev(`JSON.stringify({localDisabled:document.querySelector('[data-testid="graph-use-local"]')?.disabled??null, hasFilter:!!document.querySelector('[data-testid="graph-use-filter"]'), hasForce:!!document.querySelector('[data-testid="graph-force"]'), hasCanvas:!!document.querySelector('[data-testid="graph-canvas"]')})`));
  await ev(`document.querySelector('[data-testid="graph-force"]')?.click()`); await sleep(100);
  const confirmShown=await ev(`!!document.querySelector('[data-testid="graph-force-confirm"]')`);
  await ev(`document.querySelector('[data-testid="graph-force-cancel"]')?.click()`); await sleep(100);
  const cancelled=await ev(`!document.querySelector('[data-testid="graph-force-confirm"]') && !!document.querySelector('[data-testid="graph-too-large"]')`);
  await ev(`document.querySelector('[data-testid="graph-use-filter"]')?.click()`); await sleep(100);
  const filterFocused=await ev(`document.activeElement?.getAttribute('data-testid')==='graph-filter-glob'||document.activeElement?.getAttribute('data-testid')==='graph-filter-folders'`);
  await ev(`(()=>{const el=document.querySelector('[data-testid="graph-filter-glob"]'); el.value='n-0???.md'; el.dispatchEvent(new Event('input',{bubbles:true})); return true})()`);
  await ev(`document.querySelector('[data-testid="graph-apply-filters"]')?.click()`);
  await waitFor(async()=>await ev(`!!document.querySelector('[data-testid="graph-stats"]') && document.querySelector('[data-testid="graph-stats"]').textContent.includes('节点 1000')`),30000,'filtered data');
  const filteredStats=await ev(`document.querySelector('[data-testid="graph-stats"]')?.textContent??''`);
  const press=async(key,code,vk,mods=0)=>{await send('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode:vk,nativeVirtualKeyCode:vk,modifiers:mods});await send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:vk,nativeVirtualKeyCode:vk,modifiers:mods})};
  await press('o','KeyO',79,2); await waitFor(async()=>await ev(`!!document.querySelector('[data-testid="quick-open"]')`),5000,'quick open'); await sleep(200);
  await send('Input.insertText',{text:'n-0000'}); await sleep(700); await press('Enter','Enter',13);
  await waitFor(async()=>await ev(`!document.querySelector('[data-testid="graph-mode-local"]')?.disabled`),8000,'local enabled after opening note');
  await ev(`document.querySelector('[data-testid="graph-mode-local"]').click()`);
  await waitFor(async()=>await ev(`document.querySelector('[data-testid="graph-mode-local"]')?.getAttribute('aria-pressed')==='true' && !!document.querySelector('[data-testid="graph-stats"]') && !document.querySelector('[data-testid="graph-stats"]').textContent.includes('1000')`),15000,'local graph stats');
  await sleep(500);
  const localStats=await ev(`document.querySelector('[data-testid="graph-stats"]')?.textContent??''`);
  const localMode=await ev(`document.querySelector('[data-testid="graph-mode-local"]')?.getAttribute('aria-pressed')??''`);
  const hasLocalCanvas=await ev(`!!document.querySelector('[data-testid="graph-canvas"]')`);
  const hover=JSON.parse(await ev(`(()=>{ const cy=document.querySelector('[data-testid="graph-canvas"]')?._cyreg?.cy; if(!cy) return JSON.stringify({found:false}); const ns=cy.nodes(); const node=ns.filter((n)=>n.data('relPath')!=='n-0000.md')[0]||ns[0]; const before=cy.$('.kp-graph-dimmed').length; node.emit('mouseover'); const dim=cy.$('.kp-graph-dimmed').length; const hi=cy.$('.kp-graph-highlighted').length; node.emit('mouseout'); const after=cy.$('.kp-graph-dimmed').length; window.__clickNode=node.id(); return JSON.stringify({found:true,before,dim,hi,after,label:node.data('label'),relPath:node.data('relPath')}); })()`));
  const tabsBefore=await ev(`JSON.stringify([...document.querySelectorAll('[role=tab]')].map((e)=>e.textContent))`);
  await ev(`document.querySelector('[data-testid="graph-canvas"]')?._cyreg?.cy.getElementById(window.__clickNode)?.emit('tap')`);
  await sleep(800);
  const tabsAfter=await ev(`JSON.stringify([...document.querySelectorAll('[role=tab]')].map((e)=>e.textContent))`);
  const report={date:new Date().toISOString(),notes,tooLargeShown:true,tooLargeMs:Date.now()-t0,tooLargeText:tooText,buttons,confirmShown,cancelled,filterFocused,filteredStats,pathGlob:'n-0???.md',localStats,localMode,hasLocalCanvas,hover,tabsBefore:JSON.parse(tabsBefore),tabsAfter:JSON.parse(tabsAfter)};
  console.log(JSON.stringify(report,null,2)); if(jsonOut)writeFileSync(path.resolve(jsonOut),JSON.stringify(report,null,2)+'\n');
}catch(err){console.error('PROBE_FAILED: '+(err instanceof Error?err.message:String(err)));process.exitCode=1}finally{try{ws?.close()}catch{/* closed */} if(child?.pid){try{execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'})}catch{/*exited*/}} if(root)console.error('isolated root: '+root)}
