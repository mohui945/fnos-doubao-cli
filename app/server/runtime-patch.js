'use strict';
/**
 * 豆包运行时补丁（由管理服务在启动 / 升级后调用）。
 *
 * 与 scripts/patch-runtime.py 保持同一组规则。这里使用 Node 内置模块，
 * 因为 fnOS 运行管理服务时不保证存在 Python。
 *
 * 问答补丁只在 DOUBAO_CHAT_ONLY=1 的 ACP 进程中生效：
 *  - 所有本地工具都经过 ACP 审批过滤，包括恢复的旧会话；
 *  - 禁止切换到 bypass_permissions；
 *  - 不解析斜杠技能；
 *  - 云端任务的权限固定为 ask_always。
 */

const fs = require('fs');
const path = require('path');

const PERM_DECL =
  'const __DBF=(globalThis.process&&globalThis.process.env&&' +
  'globalThis.process.env.DOUBAO_PERMISSION_MODE)||"";';
const CHAT_DECL =
  'const __DBF_CHAT__=(globalThis.process&&globalThis.process.env&&' +
  'globalThis.process.env.DOUBAO_CHAT_ONLY)==="1";' +
  'const __DBF_WEB_TOOLS__=new Set([' +
  '"WebSearch","web_search","webSearch","general_search","google_search","BingWebSearch",' +
  '"ImageSearch","image_search","ScholarSearch","scholar_search","visual_search",' +
  '"web.fetch","web_fetch","WebFetch","neotix.webFetch.fetch"' +
  ']);' +
  'const __DBF_ALLOW_TOOL__=function(name){' +
  'const n=String(name||"").trim();' +
  // MCP 代理名可能以 __general_search 结尾，不能按后缀放行。
  'if(!n||n.includes("__")||n.startsWith("mcp"))return false;' +
  'return __DBF_WEB_TOOLS__.has(n);' +
  '};';

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (_) {
    return '';
  }
}

function writeIfChanged(file, before, after) {
  if (after === before) return false;
  fs.writeFileSync(file, after, 'utf8');
  return true;
}

function injectDecl(src, decl) {
  if (src.includes(decl)) return src;
  const at = src.indexOf('(()=>{');
  if (at !== 0) throw new Error('找不到运行时入口包装器');
  return src.slice(0, 6) + decl + src.slice(6);
}

function replaceExact(src, oldText, newText, expected = 1) {
  const got = src.split(oldText).length - 1;
  if (got !== expected) {
    throw new Error(`运行时锚点数量不符（期望 ${expected}，实际 ${got}）：${oldText.slice(0, 72)}`);
  }
  return src.split(oldText).join(newText);
}

function versionParts(version) {
  const m = String(version || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

function atLeast(version, major, minor) {
  const [a, b] = versionParts(version);
  return a > major || (a === major && b >= minor);
}

function patchPermission237Router(src) {
  let out = injectDecl(src, PERM_DECL, '__DBF');
  const rules = [
    ['!this.startupSettings.permission&&(this.preferredPermission=t.mode)',
      '!this.startupSettings.permission&&!__DBF&&(this.preferredPermission=t.mode)', 1],
    ['permission:t?.permission??this.preferredPermission',
      'permission:(__DBF||t?.permission||this.preferredPermission)', 1],
    ['this.preferredPermission="ask_risky"',
      'this.preferredPermission=(__DBF||"ask_risky")', 1],
    ['permission:e.level', 'permission:(__DBF||e.level)', 2],
    ['this.preferredPermission=e.level',
      'this.preferredPermission=(__DBF||e.level)', 1],
  ];
  for (const [oldText, newText, count] of rules) {
    if (out.includes('__DBF')) {
      // 已注入声明不等于每条规则都存在；下面仍逐条检查会误报。
      // 已打过完整补丁的文件由调用方按声明直接跳过。
    }
    out = replaceExact(out, oldText, newText, count);
  }
  return out;
}

function patchPermission237Chat(src) {
  let out = injectDecl(src, PERM_DECL, '__DBF');
  return replaceExact(
    out,
    'async function G(e,t,r){let i={};t.permission&&',
    'async function G(e,t,r){let i={};(__DBF&&(t.permission=__DBF)),t.permission&&',
    1
  );
}

function patch239RouterPermission(src) {
  let out = src;
  if (!out.includes('const __DBF=')) {
    out = injectDecl(out, PERM_DECL);
    const rules = [
      ['!t.mode||this.startupSettings.permission||this.defaultPermission||(this.preferredPermission=t.mode)',
        '!t.mode||this.startupSettings.permission||this.defaultPermission||__DBF||(this.preferredPermission=t.mode)', 1],
      ['permission:t?.permission??this.preferredPermission',
        'permission:(__DBF||t?.permission||this.preferredPermission)', 1],
      ['this.preferredPermission=this.defaultPermission??ej',
        'this.preferredPermission=(__DBF||(this.defaultPermission??ej))', 1],
      ['t.settings={...t.settings,permission:e.level},t.permissionPreference=e.level',
        't.settings={...t.settings,permission:(__DBF||e.level)},t.permissionPreference=e.level', 1],
      ['t.settings={...t.settings,permission:e.level},this.preferredPermission=e.level',
        't.settings={...t.settings,permission:(__DBF||e.level)},this.preferredPermission=(__DBF||e.level)', 1],
      ['t.permission&&(this.preferredPermission=t.permission)',
        't.permission&&(this.preferredPermission=(__DBF||t.permission))', 1],
    ];
    for (const [oldText, newText, count] of rules) {
      out = replaceExact(out, oldText, newText, count);
    }
  }
  return out;
}

function patch239RouterChat(src) {
  let out = src;
  if (out.includes('const __DBF_CHAT__=')) return out;
  out = injectDecl(out, CHAT_DECL);
  const rules = [
    // 即使恢复的历史会话保存了 bypass，也必须经过本地工具过滤器。
    ['(D||"bypass_permissions"!==e.modes.currentModeId)&&(c=r.guardTools?.(',
      '(D||__DBF_CHAT__||"bypass_permissions"!==e.modes.currentModeId)&&(c=r.guardTools?.(', 1],
    // 问答页不暴露模式切换；这里仍拒绝绕过，防止其他 ACP 客户端接入。
    ['.onRequest("session/set_mode",({params:e,client:t})=>T(e.sessionId,async n=>{',
      '.onRequest("session/set_mode",({params:e,client:t})=>T(e.sessionId,async n=>{' +
      'if(__DBF_CHAT__&&"default"!==e.modeId)throw l.GI.invalidParams(void 0,"Q&A mode only allows default permissions.");', 1],
    // 斜杠命令不得选择本地 / 云端技能。
    ['N=R&&e.skillCommands.get(R[1]),U=',
      'N=__DBF_CHAT__?void 0:R&&e.skillCommands.get(R[1]),U=', 1],
    // 不扫描 AGENTS.md、子 Agent 配置、本地技能，也不拉取云端技能清单。
    ['async function r(e,t,i=[],l){let u=await o(e);',
      'async function r(e,t,i=[],l){if(__DBF_CHAT__)return;' +
      'let u=await o(e);', 1],
    ['async function l(e,t){let[i,n]=await Promise.all([h(t),u(e)])',
      'async function l(e,t){if(__DBF_CHAT__)return[];' +
      'let[i,n]=await Promise.all([h(t),u(e)])', 1],
    ['async function d(e){let[t,i]=await Promise.all([c(e),A()]);',
      'async function d(e){if(__DBF_CHAT__)return{};' +
      'let[t,i]=await Promise.all([c(e),A()]);', 1],
    // 云端工具审批：先过滤，再决定是否需要询问 ACP 客户端。
    ['let o=new Set(n.disabled?.map(e=>e.decision)),a=n.actions.filter(e=>!o.has(e.decision)&&C[e.decision]);',
      'if(__DBF_CHAT__&&n.kind!=="ask"&&!__DBF_ALLOW_TOOL__(n.toolName||n.title)){' +
      'const bad=(n.actions||[]).find(e=>/^reject/.test(e.decision)&&C[e.decision]);' +
      'if(!bad)throw l.GI.invalidRequest(void 0,"No reject option for blocked tool.");' +
      'await t.decide({approvalId:n.approvalId,decision:bad.decision});return}' +
      'if(__DBF_CHAT__&&n.kind!=="ask"&&__DBF_ALLOW_TOOL__(n.toolName||n.title)){' +
      'const yes=(n.actions||[]).find(e=>/^allow/.test(e.decision)&&C[e.decision]);' +
      'if(yes){await t.decide({approvalId:n.approvalId,decision:yes.decision});return}}' +
      'let o=new Set(n.disabled?.map(e=>e.decision)),a=n.actions.filter(e=>!o.has(e.decision)&&C[e.decision]);', 1],
    // 本地沙箱工具：在发给 ACP 客户端之前拒绝。
    ['await d?.begin(t);let n={sessionId:e.record.id,toolCall:{toolCallId:t.toolCallId,title:t.name,kind:t.kind,rawInput:t.input,locations:I(t.input)},',
      'await d?.begin(t);' +
      'if(__DBF_CHAT__&&!__DBF_ALLOW_TOOL__(t.name)){await d?.decide(t,false);return false;}' +
      'if(__DBF_CHAT__&&__DBF_ALLOW_TOOL__(t.name)){return await d?.decide(t,true)??true;}' +
      'let n={sessionId:e.record.id,toolCall:{toolCallId:t.toolCallId,title:t.name,kind:t.kind,rawInput:t.input,locations:I(t.input)},', 1],
  ];
  for (const [oldText, newText, count] of rules) {
    out = replaceExact(out, oldText, newText, count);
  }
  return out;
}

function patch240RouterPermission(src) {
  let out = src;
  if (out.includes('const __DBF=')) return out;
  out = injectDecl(out, PERM_DECL);
  const rules = [
    ['!t.mode||this.startupSettings.permission||this.defaultPermission||(this.preferredPermission=t.mode)',
      '!t.mode||this.startupSettings.permission||this.defaultPermission||__DBF||(this.preferredPermission=t.mode)', 1],
    ['permission:t?.permission??this.preferredPermission',
      'permission:(__DBF||t?.permission||this.preferredPermission)', 1],
    ['this.preferredPermission=this.defaultPermission??eH',
      'this.preferredPermission=(__DBF||(this.defaultPermission??eH))', 1],
    ['this.preferredPermission=eH,this.alwaysAllowConfirmed=!1',
      'this.preferredPermission=(__DBF||eH),this.alwaysAllowConfirmed=!1', 1],
    ['t.settings={...t.settings,permission:e.level},t.permissionPreference=e.level',
      't.settings={...t.settings,permission:(__DBF||e.level)},t.permissionPreference=e.level', 1],
    ['t.settings={...t.settings,permission:e.level},this.preferredPermission=e.level',
      't.settings={...t.settings,permission:(__DBF||e.level)},this.preferredPermission=(__DBF||e.level)', 1],
    ['t.permission&&(this.preferredPermission=t.permission)',
      't.permission&&(this.preferredPermission=(__DBF||t.permission))', 1],
  ];
  for (const [oldText, newText, count] of rules) {
    out = replaceExact(out, oldText, newText, count);
  }
  return out;
}

function patch240RouterChat(src) {
  let out = src;
  if (out.includes('const __DBF_CHAT__=')) return out;
  out = injectDecl(out, CHAT_DECL);
  const rules = [
    // 2.40 在 ask_risky / Bash 场景新增 runtime 自动批准，过滤必须先于该分支。
    ['(x||"bypass_permissions"!==e.modes.currentModeId)&&(c=r.guardTools?.(',
      '(x||__DBF_CHAT__||"bypass_permissions"!==e.modes.currentModeId)&&(c=r.guardTools?.(', 1],
    ['if(await d?.begin(t),"runtime"===t.approvalHandling&&',
      'await d?.begin(t);' +
      'if(__DBF_CHAT__&&!__DBF_ALLOW_TOOL__(t.name)){await d?.decide(t,false);return false;}' +
      'if(__DBF_CHAT__&&__DBF_ALLOW_TOOL__(t.name)){return await d?.decide(t,true)??true;}' +
      'if("runtime"===t.approvalHandling&&', 1],
    ['.onRequest("session/set_mode",({params:e,client:t})=>U(e.sessionId,t,async i=>{',
      '.onRequest("session/set_mode",({params:e,client:t})=>U(e.sessionId,t,async i=>{' +
      'if(__DBF_CHAT__&&"default"!==e.modeId)throw l.GI.invalidParams(void 0,"Q&A mode only allows default permissions.");', 1],
    ['P=T&&e.skillCommands.get(T[1]),q=',
      'P=__DBF_CHAT__?void 0:T&&e.skillCommands.get(T[1]),q=', 1],
    // AGENTS.md / MCP 连接器 / 子 Agent 上下文。
    ['async function l(e,t={}){let{profiles:i=[],commandContext:s,signal:d}=t;',
      'async function l(e,t={}){if(__DBF_CHAT__)return;' +
      'let{profiles:i=[],commandContext:s,signal:d}=t;', 1],
    ['async function l(e,t){let[i,n]=await Promise.all([h(t),u(e)])',
      'async function l(e,t){if(__DBF_CHAT__)return[];' +
      'let[i,n]=await Promise.all([h(t),u(e)])', 1],
    ['async function d(e){let[t,i]=await Promise.all([c(e),A()]);',
      'async function d(e){if(__DBF_CHAT__)return{};' +
      'let[t,i]=await Promise.all([c(e),A()]);', 1],
    // 云端审批使用 v 作为 decision→kind 映射（2.39 为 C）。
    ['let o=new Set(n.disabled?.map(e=>e.decision)),a=n.actions.filter(e=>!o.has(e.decision)&&v[e.decision]);',
      'if(__DBF_CHAT__&&n.kind!=="ask"&&!__DBF_ALLOW_TOOL__(n.toolName||n.title)){' +
      'const bad=(n.actions||[]).find(e=>/^reject/.test(e.decision)&&v[e.decision]);' +
      'if(!bad)throw l.GI.invalidRequest(void 0,"No reject option for blocked tool.");' +
      'await t.decide({approvalId:n.approvalId,decision:bad.decision});return}' +
      'if(__DBF_CHAT__&&n.kind!=="ask"&&__DBF_ALLOW_TOOL__(n.toolName||n.title)){' +
      'const yes=(n.actions||[]).find(e=>/^allow/.test(e.decision)&&v[e.decision]);' +
      'if(yes){await t.decide({approvalId:n.approvalId,decision:yes.decision});return}}' +
      'let o=new Set(n.disabled?.map(e=>e.decision)),a=n.actions.filter(e=>!o.has(e.decision)&&v[e.decision]);', 1],
  ];
  for (const [oldText, newText, count] of rules) {
    out = replaceExact(out, oldText, newText, count);
  }
  return out;
}

function patch240ChatEntry(src) {
  let out = src;
  if (!out.includes('const __DBF_CHAT__=')) out = injectDecl(out, CHAT_DECL);
  if (!out.includes('const __DBF=')) out = injectDecl(out, PERM_DECL);
  if (out.includes('__DBF&&(t.permission=__DBF);__DBF_CHAT__&&(t.permission="ask_always")')) {
    return out;
  }
  return replaceExact(
    out,
    'async function eo(e,t,r){let i={};t.permission&&',
    'async function eo(e,t,r){let i={};__DBF&&(t.permission=__DBF);' +
      '__DBF_CHAT__&&(t.permission="ask_always");t.permission&&',
    1
  );
}

function patch239ChatEntry(src) {
  let out = src;
  if (!out.includes('const __DBF_CHAT__=')) out = injectDecl(out, CHAT_DECL);
  if (!out.includes('const __DBF=')) out = injectDecl(out, PERM_DECL);
  if (out.includes('__DBF&&(t.permission=__DBF);__DBF_CHAT__&&(t.permission="ask_always")')) {
    return out;
  }
  return replaceExact(
    out,
    'async function X(e,t,r){let i={};t.permission&&',
    'async function X(e,t,r){let i={};__DBF&&(t.permission=__DBF);' +
      '__DBF_CHAT__&&(t.permission="ask_always");t.permission&&',
    1
  );
}

/**
 * @param {string} root 运行时目录
 * @param {{chat?: boolean}} options chat=true 时要求问答补丁也成功
 * @returns {{version:string, chatSupported:boolean, changed:string[]}}
 */
function patchRuntime(root, options = {}) {
  const manifestFile = path.join(root, 'manifest.json');
  if (!fs.existsSync(manifestFile)) {
    const err = new Error('豆包运行时未安装或尚未升级完成');
    err.code = 'CHAT_RUNTIME_MISSING';
    throw err;
  }
  const manifest = JSON.parse(read(manifestFile) || '{}');
  const version = String(manifest.version || '');
  const routerFile = path.join(root, 'resources/js_app/entry-cli-router/main.js');
  const chatFile = path.join(root, 'resources/js_app/entry-cli-chat/main.js');
  const changed = [];
  const chat = options.chat !== false;

  if (!fs.existsSync(routerFile) || !fs.existsSync(chatFile)) {
    throw new Error('运行时缺少 CLI 入口文件');
  }

  if (atLeast(version, 2, 39)) {
    const is240 = atLeast(version, 2, 40);
    const routerBefore = read(routerFile);
    let routerAfter = routerBefore;
    let permissionError = '';
    try {
      routerAfter = is240 ? patch240RouterPermission(routerAfter) : patch239RouterPermission(routerAfter);
    } catch (err) {
      // 终端权限补丁与问答补丁相互独立；不能因为上游改了一处权限代码就禁用问答。
      permissionError = err.message;
      routerAfter = routerBefore.includes('const __DBF=')
        ? routerBefore
        : routerAfter.includes('const __DBF_CHAT__=') ? routerAfter : routerBefore;
    }
    if (chat) routerAfter = is240 ? patch240RouterChat(routerAfter) : patch239RouterChat(routerAfter);
    if (writeIfChanged(routerFile, routerBefore, routerAfter)) changed.push('entry-cli-router');

    const chatBefore = read(chatFile);
    let chatAfter = chatBefore;
    try {
      chatAfter = is240 ? patch240ChatEntry(chatAfter) : patch239ChatEntry(chatAfter);
    } catch (err) {
      if (chat) throw err;
    }
    if (writeIfChanged(chatFile, chatBefore, chatAfter)) changed.push('entry-cli-chat');
    return { version, chatSupported: true, changed, permissionError };
  }

  // 2.37.x：保留原有强制权限补丁。没有 ACP，因此不提供问答能力。
  if (chat) {
    const err = new Error('问答模式需要豆包 CLI 2.39.1 或更高版本');
    err.code = 'CHAT_UPGRADE_REQUIRED';
    throw err;
  }
  const routerBefore = read(routerFile);
  const routerAfter = routerBefore.includes('__DBF')
    ? routerBefore
    : patchPermission237Router(routerBefore);
  if (writeIfChanged(routerFile, routerBefore, routerAfter)) changed.push('entry-cli-router');

  const chatBefore = read(chatFile);
  const chatAfter = chatBefore.includes('__DBF') ? chatBefore : patchPermission237Chat(chatBefore);
  if (writeIfChanged(chatFile, chatBefore, chatAfter)) changed.push('entry-cli-chat');
  return { version, chatSupported: false, changed };
}

module.exports = {
  patchRuntime,
  versionParts,
  atLeast,
  // 导出给单元测试检查，不通过网络或 shell 调用。
  _internal: { replaceExact, patch239RouterChat, patch239ChatEntry },
};
