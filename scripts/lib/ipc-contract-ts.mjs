// 门禁 17 的 TS 解析：IPC call/callVoid 调用点、类型声明、事件监听与 EMITTED_EVENT_NAMES。
import ts from 'typescript';

function tsPropertyName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return name.getText();
}

function parseTsObjectLiteral(node) {
  const props = [];
  for (const p of node.properties) {
    if (ts.isPropertyAssignment(p)) {
      const key = tsPropertyName(p.name);
      const isObj = ts.isObjectLiteralExpression(p.initializer);
      props.push({ key, valueKind: isObj ? 'object' : 'value', props: isObj ? parseTsObjectLiteral(p.initializer) : null });
    } else if (ts.isShorthandPropertyAssignment(p)) {
      props.push({ key: p.name.text, valueKind: 'value', props: null });
    } else {
      props.push({ key: '*spread*', valueKind: 'spread', props: null });
    }
  }
  return props;
}

function parseTsCall(node, sf, file) {
  if (!ts.isIdentifier(node.expression) || !['call', 'callVoid'].includes(node.expression.text)) return null;
  const first = node.arguments[0];
  if (!first || !ts.isStringLiteral(first)) return null;
  const returnKind = node.expression.text === 'callVoid' ? 'void' : 'value';
  const typeArg = node.typeArguments?.[0] ?? null;
  const argNode = node.arguments[1] ?? null;
  let argsState = 'none';
  let props = [];
  if (argNode && ts.isObjectLiteralExpression(argNode)) { argsState = 'object'; props = parseTsObjectLiteral(argNode); }
  else if (argNode) argsState = 'dynamic';
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { command: first.text, file, line: pos.line + 1, returnKind, typeArg, argsState, props };
}

function parseTsListen(node, sf, file) {
  if (!ts.isIdentifier(node.expression) || !['on', 'listen'].includes(node.expression.text)) return null;
  const first = node.arguments[0];
  if (!first || !ts.isStringLiteral(first) || !first.text.startsWith('kp://')) return null;
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { event: first.text, file, line: pos.line + 1, via: node.expression.text };
}

function collectTsDeclarations(sf, file, out) {
  const visit = (node) => {
    if (ts.isInterfaceDeclaration(node)) out.types.push({ name: node.name.text, kind: 'interface', node, file });
    else if (ts.isTypeAliasDeclaration(node)) out.types.push({ name: node.name.text, kind: 'alias', node, file });
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/** 抽取 TS 文件里的 IPC 调用、类型声明、事件监听与违规的直接 invoke。 */
export function analyzeTs(source, file = '<inline>') {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = { calls: [], types: [], listens: [], emittedList: [], directInvokes: [] };
  collectTsDeclarations(sf, file, out);
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const call = parseTsCall(node, sf, file);
      if (call) out.calls.push(call);
      const listen = parseTsListen(node, sf, file);
      if (listen) out.listens.push(listen);
      if (ts.isIdentifier(node.expression) && node.expression.text === 'invoke') {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        out.directInvokes.push({ file, line: pos.line + 1 });
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'EMITTED_EVENT_NAMES' && node.initializer) {
      let init = node.initializer;
      while (ts.isAsExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
      if (ts.isArrayLiteralExpression(init)) {
        for (const el of init.elements) if (ts.isStringLiteral(el)) out.emittedList.push(el.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** 解析 PRD §5.4 事件表：表格行首为 `kp://...` 的事件名。 */
export function parsePrdEvents(prdText) {
  const names = new Set();
  for (const m of prdText.matchAll(/^\|\s*`(kp:\/\/[^`]+)`/gm)) names.add(m[1]);
  return [...names].sort();
}
