#!/usr/bin/env python3
"""给官方豆包 CLI 运行时注入权限与问答限制补丁。

2.37.x：只支持终端权限档位补丁；该版本没有 ACP，问答模式会提示升级。
2.39+ ：额外注入 DOUBAO_CHAT_ONLY 工具过滤。真正的 ACP 工具审批白名单在
        app/server/runtime-patch.js 中维护，两处锚点必须同步。

用法：python3 scripts/patch-runtime.py [runtime_dir]
脚本幂等；锚点不匹配时退出非零，避免误以为限制已经生效。
"""
import json
import os
import sys

PERM_DECL = ('const __DBF=(globalThis.process&&globalThis.process.env&&'
             'globalThis.process.env.DOUBAO_PERMISSION_MODE)||"";')
CHAT_DECL = (
    'const __DBF_CHAT__=(globalThis.process&&globalThis.process.env&&'
    'globalThis.process.env.DOUBAO_CHAT_ONLY)==="1";'
    'const __DBF_WEB_TOOLS__=new Set(['
    '"WebSearch","web_search","webSearch","general_search","google_search","BingWebSearch",'
    '"ImageSearch","image_search","ScholarSearch","scholar_search","visual_search",'
    '"web.fetch","web_fetch","WebFetch","neotix.webFetch.fetch"'
    ']);'
    'const __DBF_ALLOW_TOOL__=function(name){'
    'const n=String(name||"").trim();'
    'if(!n||n.includes("__")||n.startsWith("mcp"))return false;'
    'return __DBF_WEB_TOOLS__.has(n);'
    '};'
)


def version_tuple(root):
    try:
        with open(os.path.join(root, 'manifest.json'), encoding='utf-8') as f:
            v = json.load(f).get('version', '0.0.0')
        return tuple(int(x) for x in v.split('.')[:3])
    except Exception:
        return (0, 0, 0)


def patch_file(path, rules, decls=(), marker=''):
    with open(path, encoding='utf-8') as f:
        src = f.read()
    out = src
    if marker and marker in out:
        print(f'[patch] 已是打过补丁的版本，跳过：{path}')
        return False
    for decl in decls:
        if decl not in out:
            if not out.startswith('(()=>{'):
                raise SystemExit(f'[patch] 找不到入口包装器：{path}')
            out = '(()=>{' + decl + out[6:]
    for old, new, expect in rules:
        got = out.count(old)
        if got != expect:
            raise SystemExit(
                f'[patch] 锚点数量不符（期望 {expect}，实际 {got}）：'
                f'{old[:72]}… 于 {path}'
            )
        out = out.replace(old, new)
    if out == src:
        print(f'[patch] 已是打过补丁的版本，跳过：{path}')
        return False
    with open(path, 'w', encoding='utf-8') as f:
        f.write(out)
    print(f'[patch] 已注入：{path}')
    return True


def rules_237_router():
    return [
        ('!this.startupSettings.permission&&(this.preferredPermission=t.mode)',
         '!this.startupSettings.permission&&!__DBF&&(this.preferredPermission=t.mode)', 1),
        ('permission:t?.permission??this.preferredPermission',
         'permission:(__DBF||t?.permission||this.preferredPermission)', 1),
        ('this.preferredPermission="ask_risky"',
         'this.preferredPermission=(__DBF||"ask_risky")', 1),
        ('permission:e.level', 'permission:(__DBF||e.level)', 2),
        ('this.preferredPermission=e.level',
         'this.preferredPermission=(__DBF||e.level)', 1),
    ]


def rules_239_permission():
    return [
        ('!t.mode||this.startupSettings.permission||this.defaultPermission||(this.preferredPermission=t.mode)',
         '!t.mode||this.startupSettings.permission||this.defaultPermission||__DBF||(this.preferredPermission=t.mode)', 1),
        ('permission:t?.permission??this.preferredPermission',
         'permission:(__DBF||t?.permission||this.preferredPermission)', 1),
        ('this.preferredPermission=this.defaultPermission??ej',
         'this.preferredPermission=(__DBF||(this.defaultPermission??ej))', 1),
        ('t.settings={...t.settings,permission:e.level},t.permissionPreference=e.level',
         't.settings={...t.settings,permission:(__DBF||e.level)},t.permissionPreference=e.level', 1),
        ('t.settings={...t.settings,permission:e.level},this.preferredPermission=e.level',
         't.settings={...t.settings,permission:(__DBF||e.level)},this.preferredPermission=(__DBF||e.level)', 1),
        ('t.permission&&(this.preferredPermission=t.permission)',
         't.permission&&(this.preferredPermission=(__DBF||t.permission))', 1),
    ]


def rules_239_chat():
    return [
        ('(D||"bypass_permissions"!==e.modes.currentModeId)&&(c=r.guardTools?.(',
         '(D||__DBF_CHAT__||"bypass_permissions"!==e.modes.currentModeId)&&(c=r.guardTools?.(', 1),
        ('.onRequest("session/set_mode",({params:e,client:t})=>T(e.sessionId,async n=>{',
         '.onRequest("session/set_mode",({params:e,client:t})=>T(e.sessionId,async n=>{'
         'if(__DBF_CHAT__&&"default"!==e.modeId)throw l.GI.invalidParams(void 0,'
         '"Q&A mode only allows default permissions.");', 1),
        ('N=R&&e.skillCommands.get(R[1]),U=',
         'N=__DBF_CHAT__?void 0:R&&e.skillCommands.get(R[1]),U=', 1),
        ('async function r(e,t,i=[],l){let u=await o(e);',
         'async function r(e,t,i=[],l){if(__DBF_CHAT__)return;let u=await o(e);', 1),
        ('async function l(e,t){let[i,n]=await Promise.all([h(t),u(e)])',
         'async function l(e,t){if(__DBF_CHAT__)return[];let[i,n]=await Promise.all([h(t),u(e)])', 1),
        ('async function d(e){let[t,i]=await Promise.all([c(e),A()]);',
         'async function d(e){if(__DBF_CHAT__)return{};let[t,i]=await Promise.all([c(e),A()]);', 1),
        ('let o=new Set(n.disabled?.map(e=>e.decision)),a=n.actions.filter(e=>!o.has(e.decision)&&C[e.decision]);',
         'if(__DBF_CHAT__&&n.kind!=="ask"&&!__DBF_ALLOW_TOOL__(n.toolName||n.title)){'
         'const bad=(n.actions||[]).find(e=>/^reject/.test(e.decision)&&C[e.decision]);'
         'if(!bad)throw l.GI.invalidRequest(void 0,"No reject option for blocked tool.");'
         'await t.decide({approvalId:n.approvalId,decision:bad.decision});return}'
         'if(__DBF_CHAT__&&n.kind!=="ask"&&__DBF_ALLOW_TOOL__(n.toolName||n.title)){'
         'const yes=(n.actions||[]).find(e=>/^allow/.test(e.decision)&&C[e.decision]);'
         'if(yes){await t.decide({approvalId:n.approvalId,decision:yes.decision});return}}'
         'let o=new Set(n.disabled?.map(e=>e.decision)),a=n.actions.filter(e=>!o.has(e.decision)&&C[e.decision]);', 1),
        ('await d?.begin(t);let n={sessionId:e.record.id,toolCall:{toolCallId:t.toolCallId,title:t.name,kind:t.kind,rawInput:t.input,locations:I(t.input)},',
         'await d?.begin(t);'
         'if(__DBF_CHAT__&&!__DBF_ALLOW_TOOL__(t.name)){await d?.decide(t,false);return false;}'
         'if(__DBF_CHAT__&&__DBF_ALLOW_TOOL__(t.name)){return await d?.decide(t,true)??true;}'
         'let n={sessionId:e.record.id,toolCall:{toolCallId:t.toolCallId,title:t.name,kind:t.kind,rawInput:t.input,locations:I(t.input)},', 1),
    ]


def rules_240_permission():
    return [
        ('!t.mode||this.startupSettings.permission||this.defaultPermission||(this.preferredPermission=t.mode)',
         '!t.mode||this.startupSettings.permission||this.defaultPermission||__DBF||(this.preferredPermission=t.mode)', 1),
        ('permission:t?.permission??this.preferredPermission',
         'permission:(__DBF||t?.permission||this.preferredPermission)', 1),
        ('this.preferredPermission=this.defaultPermission??eH',
         'this.preferredPermission=(__DBF||(this.defaultPermission??eH))', 1),
        ('this.preferredPermission=eH,this.alwaysAllowConfirmed=!1',
         'this.preferredPermission=(__DBF||eH),this.alwaysAllowConfirmed=!1', 1),
        ('t.settings={...t.settings,permission:e.level},t.permissionPreference=e.level',
         't.settings={...t.settings,permission:(__DBF||e.level)},t.permissionPreference=e.level', 1),
        ('t.settings={...t.settings,permission:e.level},this.preferredPermission=e.level',
         't.settings={...t.settings,permission:(__DBF||e.level)},this.preferredPermission=(__DBF||e.level)', 1),
        ('t.permission&&(this.preferredPermission=t.permission)',
         't.permission&&(this.preferredPermission=(__DBF||t.permission))', 1),
    ]


def rules_240_chat():
    return [
        ('(x||"bypass_permissions"!==e.modes.currentModeId)&&(c=r.guardTools?.(',
         '(x||__DBF_CHAT__||"bypass_permissions"!==e.modes.currentModeId)&&(c=r.guardTools?.(', 1),
        ('if(await d?.begin(t),"runtime"===t.approvalHandling&&',
         'await d?.begin(t);'
         'if(__DBF_CHAT__&&!__DBF_ALLOW_TOOL__(t.name)){await d?.decide(t,false);return false;}'
         'if(__DBF_CHAT__&&__DBF_ALLOW_TOOL__(t.name)){return await d?.decide(t,true)??true;}'
         'if("runtime"===t.approvalHandling&&', 1),
        ('.onRequest("session/set_mode",({params:e,client:t})=>U(e.sessionId,t,async i=>{',
         '.onRequest("session/set_mode",({params:e,client:t})=>U(e.sessionId,t,async i=>{'
         'if(__DBF_CHAT__&&"default"!==e.modeId)throw l.GI.invalidParams(void 0,'
         '"Q&A mode only allows default permissions.");', 1),
        ('P=T&&e.skillCommands.get(T[1]),q=',
         'P=__DBF_CHAT__?void 0:T&&e.skillCommands.get(T[1]),q=', 1),
        ('async function l(e,t={}){let{profiles:i=[],commandContext:s,signal:d}=t;',
         'async function l(e,t={}){if(__DBF_CHAT__)return;'
         'let{profiles:i=[],commandContext:s,signal:d}=t;', 1),
        ('async function l(e,t){let[i,n]=await Promise.all([h(t),u(e)])',
         'async function l(e,t){if(__DBF_CHAT__)return[];'
         'let[i,n]=await Promise.all([h(t),u(e)])', 1),
        ('async function d(e){let[t,i]=await Promise.all([c(e),A()]);',
         'async function d(e){if(__DBF_CHAT__)return{};'
         'let[t,i]=await Promise.all([c(e),A()]);', 1),
        ('let o=new Set(n.disabled?.map(e=>e.decision)),a=n.actions.filter(e=>!o.has(e.decision)&&v[e.decision]);',
         'if(__DBF_CHAT__&&n.kind!=="ask"&&!__DBF_ALLOW_TOOL__(n.toolName||n.title)){'
         'const bad=(n.actions||[]).find(e=>/^reject/.test(e.decision)&&v[e.decision]);'
         'if(!bad)throw l.GI.invalidRequest(void 0,"No reject option for blocked tool.");'
         'await t.decide({approvalId:n.approvalId,decision:bad.decision});return}'
         'if(__DBF_CHAT__&&n.kind!=="ask"&&__DBF_ALLOW_TOOL__(n.toolName||n.title)){'
         'const yes=(n.actions||[]).find(e=>/^allow/.test(e.decision)&&v[e.decision]);'
         'if(yes){await t.decide({approvalId:n.approvalId,decision:yes.decision});return}}'
         'let o=new Set(n.disabled?.map(e=>e.decision)),a=n.actions.filter(e=>!o.has(e.decision)&&v[e.decision]);', 1),
    ]


def main():
    root = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        os.path.dirname(os.path.abspath(__file__)), '..', 'app', 'runtime')
    router = os.path.join(root, 'resources/js_app/entry-cli-router/main.js')
    chat = os.path.join(root, 'resources/js_app/entry-cli-chat/main.js')
    version = version_tuple(root)
    if version >= (2, 40):
        try:
            patch_file(router, rules_240_permission(), [PERM_DECL], 'const __DBF=')
        except SystemExit as exc:
            print(f'[patch] 警告：2.40 终端权限补丁未完全匹配：{exc}', file=sys.stderr)
        patch_file(router, rules_240_chat(), [CHAT_DECL], 'const __DBF_CHAT__=')
        patch_file(chat, [(
            'async function eo(e,t,r){let i={};t.permission&&',
            'async function eo(e,t,r){let i={};__DBF&&(t.permission=__DBF);'
            '__DBF_CHAT__&&(t.permission="ask_always");t.permission&&', 1,
        )], [PERM_DECL, CHAT_DECL], '__DBF&&(t.permission=__DBF);__DBF_CHAT__')
    elif version >= (2, 39):
        # 权限补丁可能因上游结构变化单独失配；问答补丁仍必须严格成功。
        try:
            patch_file(router, rules_239_permission(), [PERM_DECL], 'const __DBF=')
        except SystemExit as exc:
            print(f'[patch] 警告：2.39 终端权限补丁未完全匹配：{exc}', file=sys.stderr)
        patch_file(router, rules_239_chat(), [CHAT_DECL], 'const __DBF_CHAT__=')
        patch_file(chat, [(
            'async function X(e,t,r){let i={};t.permission&&',
            'async function X(e,t,r){let i={};__DBF&&(t.permission=__DBF);'
            '__DBF_CHAT__&&(t.permission="ask_always");t.permission&&', 1,
        )], [PERM_DECL, CHAT_DECL], '__DBF&&(t.permission=__DBF);__DBF_CHAT__')
    else:
        patch_file(router, rules_237_router(), [PERM_DECL], 'const __DBF=')
        patch_file(chat, [(
            'async function G(e,t,r){let i={};t.permission&&',
            'async function G(e,t,r){let i={};(__DBF&&(t.permission=__DBF)),t.permission&&', 1,
        )], [PERM_DECL], '__DBF&&(t.permission=__DBF)')
    print('[patch] 完成')


if __name__ == '__main__':
    main()
