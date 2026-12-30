// 门禁 17 自检：解析器行为 + 反例（参数漂移 / 返回字段漂移 / 未知事件 / TS 监听拼错）必须失败。
import { analyzeTs } from './ipc-contract-ts.mjs';
import { parseRustCommands, parseRustStructs } from './ipc-contract-rust.mjs';
import { indexTsTypes } from './ipc-contract-shapes.mjs';
import { validateContract, validateEvents } from './ipc-contract-check.mjs';

export const SAMPLE_RUST = [
  'use tauri::State;',
  '#[tauri::command]',
  'pub async fn demo_flat(rel_path: String, include_embeds: Option<bool>, state: State<\'_, AppState>) -> Result<Vec<ItemView>, KpError> { todo!() }',
  '#[tauri::command]',
  'pub async fn demo_args(state: State<\'_, AppState>, args: DemoArgs) -> Result<ItemView, KpError> { todo!() }',
  '#[derive(Serialize)]',
  '#[serde(rename_all = "camelCase")]',
  'pub struct ItemView { pub rel_path: String, pub nested: Option<NestedView> }',
  '#[derive(Serialize)]',
  '#[serde(rename_all = "camelCase")]',
  'pub struct NestedView { pub is_dir: bool, pub count: usize }',
  '#[derive(Deserialize)]',
  '#[serde(rename_all = "camelCase")]',
  'pub struct DemoArgs { pub rel_path: String, pub content: String, pub on_conflict: Option<String> }',
  'fn emit_demo(app: &tauri::AppHandle) { let _ = app.emit("kp://demo/done", ()); }',
].join('\n');

const SAMPLE_TS = [
  'interface NestedView { isDir: boolean; count: number; }',
  'interface ItemView { relPath: string; nested: NestedView | null; }',
  "const okFlat = () => call<ItemView[]>('demo_flat', { relPath, includeEmbeds });",
  "const okArgs = () => call<ItemView>('demo_args', { args: { relPath, content, onConflict } });",
].join('\n');

function syntheticModel({ rustSrc = SAMPLE_RUST, tsSrc = SAMPLE_TS, extraEvents = [], prdEvents = ['kp://demo/done'], emitted = ['kp://demo/done'], whitelist = {} } = {}) {
  const rustStructs = new Map(parseRustStructs(rustSrc, 'fixture.rs').map((s) => [s.name, s]));
  const ts = analyzeTs(tsSrc, 'fixture.ts');
  const events = new Set([...rustSrc.matchAll(/"(kp:\/\/[^"]+)"/g)].map((m) => m[1]));
  for (const e of extraEvents) events.add(e);
  return {
    rustCommands: parseRustCommands(rustSrc, 'fixture.rs'), rustStructs, rustEvents: [...events], prdEvents,
    tsCalls: ts.calls, tsTypes: indexTsTypes(ts.types), tsListens: ts.listens, tsEmittedList: emitted, tsDirectInvokes: [], whitelist,
  };
}

const errorText = (model) => validateContract(model).errors.join('\n');

function parserSelfTests() {
  return [
    ['解析：call/callVoid、单双引号、泛型与 args 键', () => {
      const src = "call('a_b'); call(\"c_d\"); call<Foo>('e_f'); callVoid('g_h', { args: { k: 1 } }); callVoid( \"x_y\" );";
      const calls = analyzeTs(src, 'x.ts').calls;
      const got = calls.map((c) => c.command).join(',');
      const ok = got === 'a_b,c_d,e_f,g_h,x_y' && calls[3].returnKind === 'void' && calls[3].argsState === 'object';
      return { ok, detail: got };
    }],
    ['解析：Rust 扁平参数 camelCase / Args 结构体 / serde 字段名', () => {
      const cmds = parseRustCommands(SAMPLE_RUST, 'fixture.rs');
      const structs = new Map(parseRustStructs(SAMPLE_RUST, 'fixture.rs').map((s) => [s.name, s]));
      const flat = cmds.find((c) => c.name === 'demo_flat');
      const args = cmds.find((c) => c.name === 'demo_args');
      const keys = flat.params.map((p) => p.key).join(',');
      const fields = structs.get('DemoArgs').fields.map((f) => f.jsName).join(',');
      const ok = keys === 'relPath,includeEmbeds' && flat.params[1].optional && args.structArg?.type === 'DemoArgs' && fields === 'relPath,content,onConflict';
      return { ok, detail: `${keys} | ${fields}` };
    }],
  ];
}

function contractCounterexamples() {
  const badFlat = SAMPLE_TS.replace('{ relPath, includeEmbeds }', '{ relPathx, includeEmbeds }');
  const badArgs = SAMPLE_TS.replace('{ args: { relPath, content, onConflict } }', "{ args: { rel_path: 'x', contentx: 'y', onConflict } }");
  const wrapped = SAMPLE_TS.replace("call<ItemView[]>('demo_flat', { relPath, includeEmbeds })", "call<ItemView>('demo_flat', { args: { relPath, includeEmbeds } })");
  const fieldDrift = SAMPLE_TS.replace('nested: NestedView | null;', 'nestedx: NestedView | null;');
  const nestedDrift = SAMPLE_TS.replace('count: number;', 'countx: number;');
  const typeDrift = SAMPLE_TS.replace('isDir: boolean;', 'isDir: string;');
  const voidMismatch = SAMPLE_TS.replace("call<ItemView>('demo_args', { args: { relPath, content, onConflict } })", "callVoid('demo_args', { args: { relPath, content, onConflict } })");
  const typoListen = SAMPLE_TS + "\nconst bad = () => on<X>('kp://demo/donee');";
  const cases = [
    ['正向：参数与返回字段一致时零错误', () => {
      const errors = validateContract(syntheticModel()).errors;
      return { ok: errors.length === 0, detail: errors.slice(0, 2).join('; ') };
    }],
    ['反例：扁平参数名漂移必须失败（含缺少必填）', () => {
      const text = errorText(syntheticModel({ tsSrc: badFlat }));
      return { ok: text.includes('参数名漂移 demo_flat.relPathx') && text.includes('缺少必填参数 demo_flat.relPath'), detail: text.split('\n')[0] };
    }],
    ['反例：Args 结构体字段漂移必须失败', () => {
      const text = errorText(syntheticModel({ tsSrc: badArgs }));
      return { ok: text.includes('参数名漂移 demo_args.args.rel_path') && text.includes('缺少必填参数 demo_args.args.relPath') && text.includes('缺少必填参数 demo_args.args.content'), detail: text.split('\n')[0] };
    }],
    ['反例：扁平命令被 { args } 包装必须失败', () => {
      const text = errorText(syntheticModel({ tsSrc: wrapped }));
      return { ok: text.includes('参数形状漂移 demo_flat') && text.includes('扁平键'), detail: text.split('\n')[0] };
    }],
    ['反例：返回结构顶层字段漂移必须失败', () => {
      const text = errorText(syntheticModel({ tsSrc: fieldDrift }));
      return { ok: text.includes('返回字段漂移 demo_flat[].nested') && text.includes('nestedx'), detail: text.split('\n')[0] };
    }],
    ['反例：返回嵌套结构字段漂移必须失败', () => {
      const text = errorText(syntheticModel({ tsSrc: nestedDrift }));
      return { ok: text.includes('返回字段漂移 demo_args.nested.count') && text.includes('countx'), detail: text.split('\n')[0] };
    }],
    ['反例：返回字段标量类型漂移必须失败', () => {
      const text = errorText(syntheticModel({ tsSrc: typeDrift }));
      return { ok: text.includes('返回类型漂移 demo_args.nested.isDir'), detail: text.split('\n')[0] };
    }],
    ['反例：callVoid 丢弃 Rust 返回值必须失败', () => {
      const text = errorText(syntheticModel({ tsSrc: voidMismatch }));
      return { ok: text.includes('返回形状漂移 demo_args') && text.includes('callVoid'), detail: text.split('\n')[0] };
    }],
    ['反例：Rust 发出 PRD 未定义事件必须失败', () => {
      const text = errorText(syntheticModel({ extraEvents: ['kp://ghost/emit'] }));
      return { ok: text.includes('PRD §5.4 未定义的事件：kp://ghost/emit'), detail: text.split('\n')[0] };
    }],
    ['反例：TS 监听拼错/不存在事件必须失败', () => {
      const text = errorText(syntheticModel({ tsSrc: typoListen }));
      return { ok: text.includes('TS 监听了不存在/拼错的事件：kp://demo/donee'), detail: text.split('\n')[0] };
    }],
  ];
  const ev = (over) => validateEvents({ rustEvents: ['kp://demo/done'], prdEvents: ['kp://demo/done'], tsListens: [], tsEmittedList: ['kp://demo/done'], whitelist: {}, ...over });
  cases.push(['反例：PRD 已定义未 emit 且无白名单说明必须失败', () => {
    const e = ev({ prdEvents: ['kp://demo/done', 'kp://demo/missing'] }).errors;
    return { ok: e.some((x) => x.includes('尚未 emit 且未列入白名单说明：kp://demo/missing')), detail: e[0] };
  }]);
  cases.push(['白名单：有说明通过；已 emit 的陈旧条目必须失败', () => {
    const wl = { 'kp://demo/missing': { status: 'planned-m9', reason: '测试用' } };
    const ok = ev({ prdEvents: ['kp://demo/done', 'kp://demo/missing'], whitelist: wl }).errors.length === 0;
    const stale = ev({ prdEvents: ['kp://demo/done', 'kp://demo/missing'], rustEvents: ['kp://demo/done', 'kp://demo/missing'], tsEmittedList: ['kp://demo/done', 'kp://demo/missing'], whitelist: wl }).errors;
    return { ok: ok && stale.some((x) => x.includes('白名单条目已实际 emit')), detail: stale[0] };
  }]);
  cases.push(['反例：TS EMITTED_EVENT_NAMES 与 Rust emit 不一致必须失败', () => {
    const e = ev({ rustEvents: ['kp://demo/done', 'kp://demo/extra'], tsEmittedList: ['kp://demo/done'] }).errors;
    return { ok: e.some((x) => x.includes('TS EMITTED_EVENT_NAMES 漏掉 Rust 已 emit 的事件：kp://demo/extra')), detail: e[0] };
  }]);
  return cases;
}

export function runSelfTest() {
  const cases = [...parserSelfTests(), ...contractCounterexamples()];
  let pass = 0;
  for (const [name, fn] of cases) {
    let r;
    try { r = fn(); } catch (err) { r = { ok: false, detail: err instanceof Error ? err.message : String(err) }; }
    if (r.ok) pass += 1;
    else console.error('❌ 自检失败：' + name + (r.detail ? '（' + r.detail + '）' : ''));
  }
  console.log('自检：' + pass + '/' + cases.length + ' 通过（解析 + 参数/返回漂移/未知事件反例）');
  process.exit(pass === cases.length ? 0 : 1);
}

