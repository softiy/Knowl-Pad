// WebView2 CDP 驱动：用 DevTools 协议打开 5 篇并编辑（不启用 UI Automation 无障碍树）。
// 为什么不用 UIA：UIA 枚举 DOM 会让 WebView2 建立完整 accessibility tree，实测同一状态比 CDP 驱动高约 19MB，
// 这是测量夹具开销、不是产品常驻内存；CDP 仍带 remote-debugging 端口/额外 utility 进程，结果偏保守。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch { /* 继续等 */ }
    await sleep(150);
  }
  throw new Error('等待超时：' + label);
}

export async function driveEdit5({ port, targets, doEdit }) {
  const listUrl = 'http://127.0.0.1:' + port + '/json/list';
  const page = await waitFor(async () => {
    const res = await fetch(listUrl);
    const list = await res.json();
    return list.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || list.find((t) => t.type === 'page');
  }, 30000, 'CDP page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable');
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };
  const key = async (type, k, code, vk, mods = 0) => send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods });
  const tabNames = async () => JSON.parse(await ev('JSON.stringify([...document.querySelectorAll("[role=tab]")].map(e=>e.textContent))') || '[]');
  const press = async (k, code, vk, mods = 0) => { await key('keyDown', k, code, vk, mods); await sleep(40); await key('keyUp', k, code, vk, mods); };
  // 等工作区就绪（文件树 + 编辑器区域）
  await waitFor(async () => String(await ev('document.body.innerText')).includes('从文件树打开一篇笔记开始编辑'), 30000, 'workspace ready');
  await sleep(2500); // 等首次索引/对账稳定（与旧流程一致）
  for (let i = 0; i < targets.length; i += 1) {
    const name = targets[i].name;
    const short = name.replace('.md', '');
    const before = (await tabNames()).length;
    await press('o', 'KeyO', 79, 2);
    await waitFor(async () => !!(await ev('!!document.querySelector("[data-testid=quick-open]")')), 4000, 'quick open');
    await sleep(250);
    await press('a', 'KeyA', 65, 2);
    await press('Backspace', 'Backspace', 8);
    await sleep(150);
    await send('Input.insertText', { text: name });
    await sleep(900);
    await press('Enter', 'Enter', 13);
    await waitFor(async () => (await tabNames()).some((t) => t.startsWith(short)), 6000, 'tab ' + name);
    await waitFor(async () => (await tabNames()).length > before, 3000, 'tab count');
    await sleep(900);
    if (doEdit) {
      const rect = JSON.parse((await ev('(()=>{const e=document.querySelector("[data-testid=editor-host] .cm-content")||document.querySelector("[data-testid=editor-host] textarea")||document.querySelector("[data-testid=editor-host] [contenteditable=true]"); if(!e) return "null"; const r=e.getBoundingClientRect(); return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2});})()')) || 'null');
      if (!rect) throw new Error('编辑器区域不可见：' + name);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
      await sleep(40);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
      await sleep(450);
      await press('End', 'End', 35, 2);
      await sleep(180);
      await send('Input.insertText', { text: '\n ' + targets[i].marker });
      await sleep(1800);
    }
  }
  await sleep(1200);
  const tabs = await tabNames();
  const wsClose = new Promise((res) => { ws.onclose = res; });
  try { ws.close(); } catch { /* 已断开 */ }
  await Promise.race([wsClose, sleep(1500)]);
  return { tabs };
}
