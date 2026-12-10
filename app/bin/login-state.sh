#!/bin/bash
# 登录态维护（term / doubao-cli / cmd/main / install_callback 共用同一套语义）
#
# 背景：豆包 CLI 的设备会话密钥不能跨进程复用。升级、重装、应用被应用中心重启之后，
# 继续拿旧凭证去试只会得到 auth_unavailable —— 这个死状态连 doubao login 都会被挡住，
# 只能手工删掉 keys 和 doubao-cli-pc-login 才恢复。所以这里统一成：
#   1) 先判定当前登录态；
#   2) 判定为 auth_unavailable 时，先把旧凭证备份再整体作废，让 CLI 回到
#      login_required，用户能立刻扫码；绝不继续拿旧凭证硬试；
#   3) 安装/升级完成时默认直接作废，也就是「升级默认重新扫码」。
#
# 调用方式：source 本文件后使用 db_* 函数；调用方可通过 DB_VAR / DB_BIN / DB_HOME 覆盖。

db_var_dir() {
    printf '%s' "${DB_VAR:-${TRIM_PKGVAR:-/var/apps/doubao/var}}"
}

# 当前运行身份对应的 CLI HOME。
# v2.39.16 起恢复「一个身份一份 HOME」：device_id 由运行身份（uid）派生，
# 与 HOME 路径无关；而 CLI 的安全存储（keys/ + pc-login/device）在生成它的 uid
# 之外打不开（store_error=3）。所以共用一份 HOME 必然让另一个身份直接读不了存储。
db_identity_home() {
    local mode user dir
    mode=$(head -n 1 "$(db_var_dir)/run-mode" 2>/dev/null | tr -d '[:space:]')
    user=$(head -n 1 "$(db_var_dir)/run-user" 2>/dev/null | tr -d '[:space:]')
    [ -n "${user}" ] || user=root
    [ "${mode}" = "root" ] && user=root
    dir="$(db_var_dir)/home/${user}"
    mkdir -p "${dir}" 2>/dev/null
    chmod 700 "${dir}" 2>/dev/null
    printf '%s' "${dir}"
}

db_login_home() {
    if [ -n "${DB_HOME:-}" ]; then
        printf '%s' "${DB_HOME}"
        return 0
    fi
    printf '%s' "$(db_identity_home)"
}

# 回滚 v2.39.14/2.39.15 的「共用 HOME」布局。
# 那一版把 home/root、home/<用户>、home/doubao 全改成指向 home/shared 的软链接，
# 结果另一身份一读就是 store_error=3（存储按 uid 加密）。这里把真实目录还给每个身份：
#   shared 整体挪到 login-backup 留档（不删，里面可能有登录态备份），
#   软链接逐个换成真实目录；之后各身份自己建自己的存储即可。
# 因为 device_id 是按 uid 派生的，重建存储不会产生新的设备号 —— 只是要重新扫一次码。
db_unsplit_home() {
    local shared legacy stamp mode user
    shared="$(db_var_dir)/home/shared"
    mode=$(head -n 1 "$(db_var_dir)/run-mode" 2>/dev/null | tr -d '[:space:]')
    user=$(head -n 1 "$(db_var_dir)/run-user" 2>/dev/null | tr -d '[:space:]')
    [ -n "${user}" ] || user=root
    [ "${mode}" = "root" ] && user=root

    if [ -d "${shared}" ] && [ ! -L "${shared}" ]; then
        stamp=$(date '+%Y%m%d%H%M%S')
        mkdir -p "$(db_var_dir)/login-backup" 2>/dev/null
        if mv "${shared}" "$(db_var_dir)/login-backup/shared-legacy-${stamp}" 2>/dev/null; then
            echo "$(date '+%Y-%m-%d %H:%M:%S') - 已撤销共用 HOME 布局：${shared} 留档到 login-backup/shared-legacy-${stamp}，各身份恢复独立 CLI 目录" \
                >> "$(db_var_dir)/server.log" 2>/dev/null
        fi
    fi

    # 逐个还原成真实目录。这里必须遍历 home/ 下所有条目而不是写死几个名字：
    # 安装收尾时的运行身份可能只有 root，写死列表会把 home/<普通用户> 的软链接漏成悬空链接，
    # 之后普通用户一启动就报「无法创建应用数据目录」（软链接指向的 shared 已被挪走）。
    for legacy in "$(db_var_dir)"/home/*; do
        [ -e "${legacy}" ] || [ -L "${legacy}" ] || continue
        case "${legacy}" in
            *".legacy-"*) continue ;;
        esac
        [ -L "${legacy}" ] && rm -f "${legacy}" 2>/dev/null
        [ -d "${legacy}" ] || mkdir -p "${legacy}" 2>/dev/null
        chmod 700 "${legacy}" 2>/dev/null
    done
    mkdir -p "$(db_var_dir)/home/${user}" 2>/dev/null
    chmod 700 "$(db_var_dir)/home/${user}" 2>/dev/null
    return 0
}

db_cli_bin() {
    local b
    for b in "${DB_BIN:-}" "$(db_var_dir)/runtime/current/doubao" "${TRIM_APPDEST:-/var/apps/doubao}/runtime/doubao"; do
        [ -n "${b}" ] || continue
        if [ -x "${b}" ]; then
            printf '%s' "${b}"
            return 0
        fi
    done
    return 1
}

# 输出：ok / login_required / store_broken / auth_unavailable / missing / unknown
# store_broken 与 auth_unavailable 的区别很关键：
#   auth_unavailable 是「凭证过期/被作废」，作废旧凭证（保留设备身份）就能回到 login_required；
#   store_broken 是「设备存储本身打不开」，作废凭证毫无用处 —— 只能把整份存储隔离掉重建。
# 两者混为一谈时表现为：怎么点扫码都失败，日志里反复出现
#   [DeviceIdentity] failed to open device store, store_error=3
db_login_state() {
    local bin home out
    bin=$(db_cli_bin) || { echo missing; return 0; }
    home=$(db_login_home)
    if [ ! -d "${home}/.local/share/doubao_cli" ]; then
        echo login_required
        return 0
    fi
    out=$(HOME="${home}" DOUBAO_CLI_HOME="${home}" timeout 45 "${bin}" auth status --verify 2>&1)
    case "${out}" in
        *安全存储*|*store_error*) echo store_broken ;;
        *auth_unavailable*) echo auth_unavailable ;;
        *login_required*|*未登录*) echo login_required ;;
        *登录成功*) echo ok ;;
        *) echo unknown ;;
    esac
}

# 隔离一份打不开的设备存储（keys/ + doubao-cli-pc-login/），让 CLI 重建。
# 为什么要隔离而不是修：device 文件是加密的，密钥由 keys/ 决定，二者不自洽时
# （换过路径、跨运行时版本、被手工删过其中一半）文件层面无从修复，只能重来。
# 代价是 device_id 会重新生成一次；之后共用 HOME + 只做软重置，就不会再变了。
db_quarantine_store() {
    local home base stamp backup state bin
    home=$(db_login_home)
    base="${home}/.local/share/doubao_cli"
    [ -d "${base}/keys" ] || [ -d "${base}/doubao-cli-pc-login" ] || return 0
    stamp=$(date '+%Y%m%d%H%M%S')
    backup="$(db_var_dir)/login-backup/broken-store-${stamp}"
    mkdir -p "${backup}" 2>/dev/null
    mv "${base}/keys" "${base}/doubao-cli-pc-login" "${backup}/" 2>/dev/null
    echo "$(date '+%Y-%m-%d %H:%M:%S') - 设备存储无法打开（store_error），已隔离到 ${backup}；CLI 将重建存储并重新注册设备号，需重新扫码" \
        >> "$(db_var_dir)/server.log" 2>/dev/null
    # 立刻让 CLI 建一份干净存储，避免下一次探测又判成 login_required 之外的状态
    bin=$(db_cli_bin) || return 0
    state=$(HOME="${home}" DOUBAO_CLI_HOME="${home}" timeout 60 "${bin}" auth status 2>&1 | tail -n 1)
    echo "$(date '+%Y-%m-%d %H:%M:%S') - 重建设备存储完成：${state}" \
        >> "$(db_var_dir)/server.log" 2>/dev/null
    return 0
}

# 登录态自愈入口：按 db_login_state 的结果选正确动作。
# 全部调用方都应走这里，避免再出现「存储坏了却一直在作废凭证」的死循环。
db_recover_login() {
    case "${1:-}" in
        store_broken) db_quarantine_store ;;
        auth_unavailable) db_reset_login ;;
        *) return 0 ;;
    esac
}

# 作废旧凭证：先备份（保留最近 3 份），默认**保留设备身份**，
# 只清掉会话与凭据世代，让 CLI 回到 login_required。
# 为什么不再整目录删：keys/ 与 doubao-cli-pc-login/device 装的就是 device_id，
# 一起删掉的话下次启动会重新生成一个随机 device_id，服务端就把这台机器当成
# 一台全新设备（账号设备列表越滚越多，还要重复安全校验）。
# 只有确实要换设备身份时才用 DB_RESET_FULL=1（会连 keys/device 一起清）。
db_reset_login() {
    local home base backup stamp keep full note entry
    home=$(db_login_home)
    base="${home}/.local/share/doubao_cli"
    if [ ! -d "${base}" ]; then
        return 0
    fi
    if [ -e "${base}/keys" ] || [ -e "${base}/doubao-cli-pc-login" ]; then
        full="${DB_RESET_FULL:-0}"
        stamp=$(date '+%Y%m%d%H%M%S')
        backup="$(db_var_dir)/login-backup/reset-${stamp}"
        mkdir -p "${backup}" 2>/dev/null
        cp -a "${base}/keys" "${backup}/" 2>/dev/null
        cp -a "${base}/doubao-cli-pc-login" "${backup}/" 2>/dev/null
        if [ "${full}" = "1" ]; then
            rm -rf "${base}/keys" "${base}/doubao-cli-pc-login"
            note="已作废旧登录凭据并重置设备身份"
        else
            # 只删每个账号目录（里面有 session）与账号绑定、凭据世代；
            # keys/ 和 pc-login/device 原样留着，device_id 不变。
            for entry in "${base}"/doubao-cli-pc-login/*/; do
                [ -d "${entry}" ] && rm -rf "${entry}"
            done
            rm -f "${base}/doubao-cli-pc-login/account" \
                  "${base}/doubao-cli-pc-login/generation"
            note="已作废旧登录凭据（设备身份保留）"
        fi
        keep=$(ls -1d "$(db_var_dir)"/login-backup/reset-* 2>/dev/null | sort | head -n -3)
        [ -n "${keep}" ] && rm -rf ${keep}
        echo "$(date '+%Y-%m-%d %H:%M:%S') - ${note}（备份在 ${backup}），需重新扫码" \
            >> "$(db_var_dir)/server.log" 2>/dev/null
        return 0
    fi
    return 0
}

db_login_message() {
    printf '\033[1;33m[需要重新扫码]\033[0m 升级/重启后旧登录凭据已作废，请按提示扫码登录。\n'
}

# 修正 HOME 归属。历史版本曾以 root 身份运行（ROOT 模式或安装收尾），把
# $HOME/.local/share/doubao_cli 这类目录写成了 root:root 700。之后切回普通用户运行时，
# CLI 连目录都进不去，直接报
#   auth_unavailable：无法访问用于保存设备身份的安全存储
# 这个状态连 doubao login 都会被挡住，表现为「扫码也失败、服务任务永远起不来」。
# 这里把关键目录整体交还给运行用户；只处理确实被 root 占住的条目，避免每次白跑一遍递归。
db_fix_home_owner() {
    local user home uid gid fixed d depth
    user="${1:-}"
    home="${2:-$(db_login_home)}"
    [ -n "${user}" ] && [ "${user}" != "root" ] || return 0
    [ -d "${home}" ] || return 0
    uid=$(id -u "${user}" 2>/dev/null) || return 0
    gid=$(id -g "${user}" 2>/dev/null) || return 0
    fixed=0
    for d in "${home}" "${home}/.local" "${home}/.local/share/doubao_cli" "${home}/.cache" \
             "${home}/.config" "${home}/.pki" "${home}/.dbus" "${home}/Doubao"; do
        [ -e "${d}" ] || continue
        # 登录态文件埋在 doubao_cli 里比较深，那里看 5 层；其他目录两层足够判断
        depth=2
        case "${d}" in
            */doubao_cli) depth=5 ;;
        esac
        if [ -n "$(find "${d}" -maxdepth ${depth} \( -user root -o -group root \) -print -quit 2>/dev/null)" ]; then
            chown -R "${uid}:${gid}" "${d}" 2>/dev/null && fixed=1
        fi
    done
    if [ "${fixed}" = "1" ]; then
        echo "$(date '+%Y-%m-%d %H:%M:%S') - 已把 ${home} 下被 root 占用的目录交还给 ${user}" \
            >> "$(db_var_dir)/server.log" 2>/dev/null
    fi
    return 0
}
