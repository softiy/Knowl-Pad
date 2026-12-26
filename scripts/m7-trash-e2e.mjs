#!/usr/bin/env node
// M7 真实窗口回收站 E2E：release + clean profile + CDP 驱动文件树删除/回收站恢复/冲突/彻底删除。
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const argv = process.argv.slice(2); const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const exe = path.resolve(arg('--exe', 'target/release/knowl-pad.exe')); const jsonOut = arg('--json', '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (c) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', c], { encoding: 'utf8' }).trim();
if (!existsSync(exe)) { console.error('release exe not found: ' + exe); process.exit(2); }
if (ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count") !== '0') { console.error('knowl-pad already running'); process.exit(2); }
let root = '', child = null, ws = null; let realConfig = '', profileBackup = '', swapped = false, installed = false;
const restoreProfile = async () => { if (!realConfig) return; if (!swapped) { if (installed) rmSync(realConfig, { recursive: true, force: true }); return; } for (let i = 0; i < 20; i += 1) { try { rmSync(realConfig, { recursive: true, force: true }); renameSync(profileBackup, realConfig); swapped = false; return; } catch { await sleep(200); } } console.error('PROFILE_RESTORE_FAILED ' + profileBackup); process.exitCode = 1; };
const cleanup = async () => { try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } };
const report = { probe: 'M7 trash UI E2E', date: new Date().toISOString(), passed: false, steps: [], error: null };
const mark = (name, detail = '') => report.steps.push({ name, ok: true, detail });
try {
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-m7-trash-e2e-')); const appExe = path.join(root, 'knowl-pad.exe'); copyFileSync(exe, appExe);
  const localApp = path.join(root, 'local'); realConfig = path.join(process.env.APPDATA || '', 'com.knowlpad.desktop'); const vault = path.join(root, 'vault'); if (!process.env.APPDATA) throw new Error('APPDATA missing'); const bc = path.join(root, 'profile-backup'); profileBackup = path.join(bc, 'com.knowlpad.desktop');
  if (existsSync(realConfig)) { mkdirSync(bc, { recursive: true }); renameSync(realConfig, profileBackup); swapped = true; }
  mkdirSync(realConfig, { recursive: true }); installed = true; mkdirSync(localApp, { recursive: true }); mkdirSync(vault, { recursive: true }); mkdirSync(path.join(vault, 'archive'), { recursive: true });
  writeFileSync(path.join(vault, 'alpha.md'), '# Alpha\n\n星河独有 [[beta]] [[gamma]]\n\n#trashprobe\n');
  writeFileSync(path.join(vault, 'beta.md'), '# Beta\n\nbeta 原内容 [[alpha]]\n\n#trashprobe\n');
  writeFileSync(path.join(vault, 'gamma.md'), '# Gamma\n\ngamma 原内容\n');
  const betaOrig = readFileSync(path.join(vault, 'beta.md'), 'utf8');
  writeFileSync(path.join(vault, 'asset.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const wav = Buffer.alloc(44 + 8820); wav.write('RIFF', 0); wav.writeUInt32LE(36 + 8820, 4); wav.write('WAVE', 8); wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(8820, 40); writeFileSync(path.join(vault, 'sound.wav'), wav);
  writeFileSync(path.join(vault, 'pic-note.md'), '# 图片正向\n\n图片正向独有\n\n![本地图](asset.png)\n');
  writeFileSync(path.join(vault, 'archive', '.keep'), '');
  const db = new DatabaseSync(path.join(realConfig, 'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1'); db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'm7-e2e', Date.now(), 'trusted'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1'); db.close();
  const port = await new Promise((resolve, reject) => { const s = createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(appExe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`, WEBVIEW2_USER_DATA_FOLDER: path.join(localApp, 'webview2') }, stdio: 'ignore' });
  const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(200); } throw new Error('timeout: ' + label); };
  const page = await waitFor(async () => { const ls = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return ls.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || ls.find((t) => t.type === 'page'); }, 30000, 'cdp page');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map(); ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) { p.reject(new Error(m.error.message)); } else { p.resolve(m.result); } } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)); return r.result?.value; };
  await send('Runtime.enable');
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 30000, 'workspace');
  await waitFor(async () => (await ev(`window.__TAURI_INTERNALS__.invoke('index_status')`))?.ready === true, 60000, 'index ready'); await sleep(2000);
  const inv = (cmd, args) => ev(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}${args === undefined ? '' : ', ' + JSON.stringify({ args })})`);
  const click = async (sel) => await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e)return false; e.click(); return true;})()`);
  const exists = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})`);
  const searchTotal = async (q) => (await inv('search_fulltext', { query: q, options: {}, page: { offset: 0, limit: 20 } })).total;
  const rowExists = (name) => ev(`[...document.querySelectorAll('[data-testid="tree-row"]')].some(r=>r.textContent.includes(${JSON.stringify(name)}))`);
  if ((await searchTotal('星河独有')) !== 1) throw new Error('baseline search missing');
  const graph0 = (await inv('graph_full', {})).nodeCount;
  const tag0 = (await inv('tag_notes', { tagNorm: 'trashprobe', includeChildren: false })).length;
  if (!(graph0 >= 3) || tag0 !== 2) throw new Error('baseline graph/tag missing ' + graph0 + '/' + tag0);
  await click('[data-testid="ribbon-search"]'); await waitFor(() => exists('[data-testid="search-panel"]'), 5000, 'search panel');
  await ev(`(()=>{const el=document.querySelector('[data-testid="search-input"]'); const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(el,'图片正向独有'); el.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);
  await waitFor(async () => await ev(`document.querySelectorAll('[data-testid="search-result"]').length>0`), 10000, 'image search result'); await click('[data-testid="search-result"]');
  await waitFor(() => exists('[data-testid="mode-read"]'), 10000, 'editor image note'); await click('[data-testid="mode-read"]');
  if (await exists('[data-testid="search-close"]')) await click('[data-testid="search-close"]');
  await waitFor(async () => await ev(`(()=>{const i=document.querySelector('[data-testid="editor-preview"] img'); return !!i && i.complete && i.naturalWidth>0;})()`), 10000, 'local image loaded');
  const imgInfo = await ev(`(()=>{const i=document.querySelector('[data-testid="editor-preview"] img'); return {src:i.src,naturalWidth:i.naturalWidth,naturalHeight:i.naturalHeight,cspBlockedRemote:!!document.querySelector('.kp-remote-image')};})()`);
  if (!/asset\.localhost/.test(imgInfo.src) || imgInfo.naturalWidth < 1) throw new Error('AC-SEC-02 local image positive failed: ' + JSON.stringify(imgInfo)); report.cspPositive = imgInfo; mark('AC-SEC-02 本地图片正向：asset.localhost 图加载 naturalWidth=' + imgInfo.naturalWidth);
  const wavAbs = path.join(vault, 'sound.wav'); const audioInfo = await ev(`new Promise(resolve=>{const a=new Audio(window.__TAURI_INTERNALS__.convertFileSrc(${JSON.stringify(wavAbs)})); let done=false; a.addEventListener('loadedmetadata',()=>{if(!done){done=true; resolve({ok:true,duration:a.duration,src:a.src});}}); a.addEventListener('error',()=>{if(!done){done=true; resolve({ok:false,code:a.error?a.error.code:-1});}}); setTimeout(()=>{if(!done){done=true; resolve({ok:false,timeout:true});}},3000); a.load(); })`);
  if (!audioInfo.ok) throw new Error('AC-SEC-02 local audio positive failed: ' + JSON.stringify(audioInfo)); report.cspPositive.audio = audioInfo; mark('AC-SEC-02 本地音频正向：asset.localhost WAV metadata 加载成功 duration=' + audioInfo.duration);
  await click('[data-testid="tab-close"]'); await sleep(300);
  const deleteViaTree = async (name) => {
    await waitFor(() => rowExists(name), 5000, 'tree row ' + name);
    const clicked = await ev(`(()=>{const row=[...document.querySelectorAll('[data-testid="tree-row"]')].find(r=>r.textContent.includes(${JSON.stringify(name)})); if(!row)return false; row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20})); return true;})()`); if (!clicked) throw new Error('contextmenu failed');
    await waitFor(async () => await ev(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='删除')`), 5000, 'context delete');
    await ev(`(()=>{[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='删除').click(); return true;})()`);
    await waitFor(() => exists('[data-testid="fileops-dialog"]'), 5000, 'fileops dialog'); await sleep(300);
    if (!(await click('[data-testid="fileops-submit"]'))) throw new Error('fileops submit missing');
    await waitFor(async () => !(await exists('[data-testid="fileops-dialog"]')), 10000, 'fileops dialog closed');
  };
  const openTrash = async () => { await click('[data-testid="ribbon-trash"]'); await waitFor(() => exists('[data-testid="trash-view"]'), 5000, 'trash view'); };
  const closeTrash = async () => { await click('[data-testid="trash-close"]'); await waitFor(async () => !(await exists('[data-testid="trash-view"]')), 5000, 'trash closed'); };
  const trashIds = async () => (await inv('trash_list', { page: 1 })).items.map((x) => x.trashId);
  const trashFileOf = (id) => { const lines = readFileSync(path.join(vault, '.knowlpad', 'trash', 'manifest.json'), 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)); const rec = [...lines].reverse().find((x) => x.kind === 'intent' && x.id === id); if (!rec) throw new Error('no manifest record for ' + id); return path.join(vault, rec.trashRelPath); };
  const restoreBtn = (id) => ev(`(()=>{const b=[...document.querySelectorAll('[data-testid^="trash-restore-"]')].find(x=>x.dataset.testid===${JSON.stringify('trash-restore-')} + ${JSON.stringify(id)}); if(!b)return false; b.click(); return true;})()`);

  await deleteViaTree('alpha.md');
  if (existsSync(path.join(vault, 'alpha.md'))) throw new Error('alpha still on disk after UI delete');
  if ((await searchTotal('星河独有')) !== 0) throw new Error('deleted alpha still searchable');
  if (await rowExists('alpha.md')) throw new Error('file tree row still exists after delete');
  if (!((await inv('graph_full', {})).nodeCount < graph0)) throw new Error('graph still shows deleted alpha');
  if ((await inv('tag_notes', { tagNorm: 'trashprobe', includeChildren: false })).length !== tag0 - 1) throw new Error('tag probe still counts deleted alpha');
  mark('UI 文件树删除：磁盘/搜索/图谱/标签/文件树均隐藏 alpha');
  await openTrash(); mark('ribbon-trash 打开回收站视图');
  let ids = await trashIds(); if (ids.length !== 1) throw new Error('trash list not 1 after delete');
  if (!(await restoreBtn(ids[0]))) throw new Error('restore button missing');
  await waitFor(() => existsSync(path.join(vault, 'alpha.md')), 10000, 'alpha restored');
  await waitFor(async () => (await trashIds()).length === 0, 5000, 'trash empty after restore');
  await closeTrash(); await waitFor(() => rowExists('alpha.md'), 5000, 'alpha row back'); if ((await searchTotal('星河独有')) !== 1) throw new Error('restored alpha not searchable');
  if ((await inv('graph_full', {})).nodeCount !== graph0) throw new Error('graph nodes not restored');
  if ((await inv('tag_notes', { tagNorm: 'trashprobe', includeChildren: false })).length !== tag0) throw new Error('tag probe not restored');
  mark('UI 恢复 alpha：磁盘/搜索/图谱/标签/文件树回来');

  await deleteViaTree('beta.md'); writeFileSync(path.join(vault, 'beta.md'), '# 新 Beta\n\n外部新建\n'); await sleep(500);
  await openTrash(); ids = await trashIds(); if (!(await restoreBtn(ids[0]))) throw new Error('beta restore button missing');
  await waitFor(() => exists('[data-testid="trash-conflict"]'), 5000, 'conflict dialog');
  const cf = await ev(`document.querySelector('[data-testid="trash-conflict"]').innerText`); if (!cf.includes('恢复为新名称') || !cf.includes('恢复到其他位置') || !cf.includes('取消')) throw new Error('conflict three options missing');
  await click('[data-testid="trash-conflict-rename"]'); await waitFor(async () => !(await exists('[data-testid="trash-conflict"]')), 5000, 'conflict closed');
  if (readFileSync(path.join(vault, 'beta 1.md'), 'utf8') !== betaOrig) throw new Error('renameNew restored beta bytes differ from original'); if (readFileSync(path.join(vault, 'beta.md'), 'utf8') !== '# 新 Beta\n\n外部新建\n') throw new Error('conflict overwrote new beta');
  await closeTrash(); mark('UI 冲突：三选项可见，选重命名保留新 beta 并得到 beta 1.md');

  await deleteViaTree('gamma.md'); writeFileSync(path.join(vault, 'gamma.md'), '# 冲突 Gamma\n'); await sleep(300); await openTrash(); ids = await trashIds(); if (!(await restoreBtn(ids[0]))) throw new Error('gamma restore button missing');
  await waitFor(() => exists('[data-testid="trash-conflict"]'), 5000, 'gamma conflict'); await click('[data-testid="trash-conflict-relocate"]');
  await waitFor(() => exists('[data-testid="trash-relocate-dir"]'), 5000, 'relocate input'); await ev(`(()=>{const el=document.querySelector('[data-testid="trash-relocate-dir"]'); el.value='archive'; el.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);
  await click('[data-testid="trash-relocate-confirm"]'); await waitFor(() => existsSync(path.join(vault, 'archive', 'gamma.md')), 5000, 'gamma relocated'); await closeTrash(); mark('UI 冲突：选择其他位置 archive 恢复 gamma.md');

  await deleteViaTree('alpha.md'); await openTrash(); ids = await trashIds(); const id = ids[0];
  const tp = trashFileOf(id); if (!existsSync(tp)) throw new Error('trash file missing before confirm');
  await click(`[data-testid="trash-delete-${id}"]`); await waitFor(() => exists('[data-testid="trash-confirm-delete"]'), 3000, 'delete confirm');
  const confirmText = await ev(`document.querySelector('[data-testid="trash-confirm-delete"]').innerText`); if (!confirmText.includes('不可恢复') || !confirmText.includes('alpha.md')) throw new Error('confirm dialog missing irreversible warning/path: ' + confirmText);
  await click('[data-testid="trash-confirm-delete-cancel"]'); await waitFor(async () => !(await exists('[data-testid="trash-confirm-delete"]')), 3000, 'delete cancel dialog closed');
  if (!(await exists(`[data-testid="trash-delete-${id}"]`))) throw new Error('cancel removed item'); if (!existsSync(tp)) throw new Error('cancel removed trash file');
  await click(`[data-testid="trash-delete-${id}"]`); await waitFor(() => exists('[data-testid="trash-confirm-delete"]'), 3000, 'delete confirm2'); await click('[data-testid="trash-confirm-delete-yes"]');
  await waitFor(async () => (await trashIds()).length === 0, 5000, 'permanent delete removed from list'); if (existsSync(path.join(vault, 'alpha.md')) || existsSync(tp)) throw new Error('permanent alpha still exists');
  mark('UI 彻底删除：确认框有不可恢复提示；取消后回收站实体仍在，确认后磁盘物理删除且清单移除'); await closeTrash();

  // AC-TRASH-01 exact fixture via production Tauri commands (200 字, 5 出链, 10 入链).
  mkdirSync(path.join(vault, 'folder'), { recursive: true });
  for (let i = 0; i < 5; i += 1) writeFileSync(path.join(vault, `out${i}.md`), '目标');
  for (let i = 0; i < 10; i += 1) writeFileSync(path.join(vault, `in${i}.md`), '[[A]]');
  const acBody = '# A\n\n' + '甲'.repeat(200) + '\n\n' + [0, 1, 2, 3, 4].map((i) => `[[out${i}]]`).join(' ') + '\n\n#trashprobe\n\n真索引独有\n';
  writeFileSync(path.join(vault, 'folder', 'A.md'), acBody); const inBefore = readFileSync(path.join(vault, 'in0.md'), 'utf8');
  await waitFor(async () => (await searchTotal('真索引独有')) === 1, 15000, 'AC01 exact fixture indexed');
  const g1 = (await inv('graph_full', {})).nodeCount; const t1 = (await inv('tag_notes', { tagNorm: 'trashprobe', includeChildren: false })).length;
  const hasAc01 = JSON.stringify(await inv('file_tree', { parentRelPath: 'folder', includeHidden: false })).includes('A.md'); if (!hasAc01) throw new Error('AC01 file_tree missing A.md before delete');
  const acDel = await inv('file_delete', { relPath: 'folder/A.md', recursive: false }); if (acDel.trashedCount !== 1) throw new Error('AC01 file_delete result ' + JSON.stringify(acDel));
  if ((await searchTotal('真索引独有')) !== 0) throw new Error('AC01 deleted A still searchable');
  if ((await inv('graph_full', {})).nodeCount >= g1) throw new Error('AC01 deleted A still in graph');
  if ((await inv('tag_notes', { tagNorm: 'trashprobe', includeChildren: false })).length !== t1 - 1) throw new Error('AC01 deleted A still counted by tag');
  const goneAc01 = JSON.stringify(await inv('file_tree', { parentRelPath: 'folder', includeHidden: false })).includes('A.md'); if (goneAc01) throw new Error('AC01 file_tree still has A.md after delete');
  if (readFileSync(path.join(vault, 'in0.md'), 'utf8') !== inBefore) throw new Error('AC01 referring file bytes changed');
  ids = await trashIds(); if (ids.length !== 1) throw new Error('AC01 trash list not 1: ' + ids.length);
  const acRestored = await inv('trash_restore', { trashId: ids[0], onConflict: 'fail' }); if (acRestored.relPath !== 'folder/A.md' || acRestored.renamed) throw new Error('AC01 restore result ' + JSON.stringify(acRestored));
  await waitFor(async () => (await searchTotal('真索引独有')) === 1, 10000, 'AC01 exact fixture restored search');
  if ((await inv('graph_full', {})).nodeCount !== g1) throw new Error('AC01 graph not restored');
  if ((await inv('tag_notes', { tagNorm: 'trashprobe', includeChildren: false })).length !== t1) throw new Error('AC01 tag not restored');
  if (readFileSync(path.join(vault, 'folder', 'A.md'), 'utf8') !== acBody) throw new Error('AC01 restored bytes differ');
  const backAc01 = JSON.stringify(await inv('file_tree', { parentRelPath: 'folder', includeHidden: false })).includes('A.md'); if (!backAc01) throw new Error('AC01 file_tree missing after restore');
  mark('AC-TRASH-01 精确夹具：Tauri file_delete → 四域隐藏 → trash_restore → 四域/字节/引用方恢复');
  const csp = await ev("(async()=>{ const v=[]; const hd=(e)=>v.push(e.effectiveDirective); document.addEventListener('securitypolicyviolation',hd); let fetchOutcome='allowed'; try { await Promise.race([fetch('https://tracker.example.com/csp-probe'), new Promise((_,rej)=>setTimeout(()=>rej(new Error('timeout')),2000))]); } catch(e) { fetchOutcome=e.message==='timeout'?'timeout':'blocked'; } const img=new Image(); img.src='https://tracker.example.com/csp-img.png'; document.body.appendChild(img); await new Promise((r)=>setTimeout(r,600)); document.removeEventListener('securitypolicyviolation',hd); img.remove(); let cspHeader=''; try { const res=await fetch(location.href); cspHeader=(res.headers.get('content-security-policy')||''); } catch {} const directives=cspHeader.split(';').map(x=>x.trim()).filter(Boolean); const script=directives.find(x=>x.startsWith('script-src '))||''; return {fetchOutcome,violations:v,hasCsp:!!cspHeader,scriptHasUnsafeEval:script.includes('unsafe-eval'),scriptHasUnsafeInline:script.includes('unsafe-inline'),scriptTokenCount:script.split(' ').filter(Boolean).length,cspBytes:cspHeader.length}; })()");
  report.csp = csp; if (csp.fetchOutcome !== 'blocked' || !csp.hasCsp || csp.scriptHasUnsafeEval || csp.scriptHasUnsafeInline || !csp.violations.includes('img-src')) throw new Error('AC-SEC-02 CSP runtime check failed: ' + JSON.stringify(csp));
  mark('AC-SEC-02 真机 CSP：响应头严格（script-src 无 unsafe-eval/inline）；外链 fetch 与 img 被 CSP 阻断并触发违规事件');
  const href0 = await ev('location.href'); await ev(`location.href='https://example.com/'`); await sleep(800); const href1 = await ev('location.href'); if (href1 !== href0) throw new Error('SEC-07 https navigation not blocked: ' + href1);
  await ev(`location.href='file:///C:/Windows/win.ini'`); await sleep(800); const href2 = await ev('location.href'); if (href2 !== href0) throw new Error('SEC-07 file navigation not blocked: ' + href2);
  mark('SEC-07 真机导航：https 与 file URL 都被 navigation guard 阻止，窗口仍在原页面');
  await sleep(500);
  const logDir = path.join(realConfig, 'logs'); const logText = existsSync(logDir) ? readdirSync(logDir).filter((n) => n.startsWith('knowl-pad.log')).map((n) => readFileSync(path.join(logDir, n), 'utf8')).join('\n') : '';
  if (!logText.trim()) throw new Error('SEC-09 runtime log file missing/empty');
  for (const secret of ['星河独有', '真索引独有', 'trashprobe', '甲'.repeat(20)]) if (logText.includes(secret)) throw new Error('SEC-09 log leaked sensitive marker');
  report.logAudit = { bytes: logText.length, lines: logText.split('\n').filter(Boolean).length, leakedMarkers: 0 }; mark('SEC-09 运行时日志审计：真实操作后日志存在，搜索词/标签名/正文标记均未泄漏');
  report.passed = true;
} catch (err) { report.error = err instanceof Error ? err.stack : String(err); process.exitCode = 1; }
finally { await cleanup(); await sleep(600); await restoreProfile(); report.date = new Date().toISOString(); if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2)); if (root) console.error('isolated root: ' + root); }
