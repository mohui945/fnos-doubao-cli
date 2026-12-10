#!/bin/bash
# 把 CLI 的默认会话目录（~/Doubao/chats）接到面板设置的工作目录下。
#
# 背景：手机端/桌面客户端发起的会话由 CLI 的共享服务在自己进程里创建，路径硬编码为
# $HOME/Doubao/chats/<日期>/new-chat-N，设备侧没有参数可以覆盖（--service-start 与 -C
# 互斥，实测 invalid_arguments），也没有对应环境变量或配置项。唯一能改的是这个目录本身，
# 所以这里把它做成符号链接，指向「面板工作目录/Doubao/chats」，客户端所有新会话都落到
# 面板选定的存储位置，不再散落在应用数据目录里。
#
# 已存在的会话目录会先整体迁到目标目录（同名不覆盖），再建链接；失败时保留原状。

TRIM_PKGVAR="${TRIM_PKGVAR:-/var/apps/doubao/var}"
LOG_FILE="${TRIM_PKGVAR}/server.log"

log_msg() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') - $1" >> "${LOG_FILE}" 2>/dev/null
}

WORKDIR=$(head -n 1 "${TRIM_PKGVAR}/workdir" 2>/dev/null | tr -d '[:space:]')
[ -n "${WORKDIR}" ] || WORKDIR="/vol1"
[ -d "${WORKDIR}" ] || exit 0

# 运行身份与面板一致（root / 普通用户），链接要建在该身份的 HOME 下
MODE=$(head -n 1 "${TRIM_PKGVAR}/run-mode" 2>/dev/null | tr -d '[:space:]')
if [ "${MODE}" = "root" ]; then
    HOME_DIR="${TRIM_PKGVAR}/home/root"
    OWNER="root"
else
    USER_NAME=$(head -n 1 "${TRIM_PKGVAR}/run-user" 2>/dev/null | tr -d '[:space:]')
    [ -n "${USER_NAME}" ] || USER_NAME="root"
    HOME_DIR="${TRIM_PKGVAR}/home/${USER_NAME}"
    OWNER="${USER_NAME}"
fi
[ -d "${HOME_DIR}" ] || exit 0

TARGET="${WORKDIR}/Doubao/chats"
LINK="${HOME_DIR}/Doubao/chats"

mkdir -p "${WORKDIR}/Doubao" "${TARGET}" 2>/dev/null
if [ "${OWNER}" != "root" ]; then
    chown -R "${OWNER}" "${WORKDIR}/Doubao" 2>/dev/null
fi

if [ -L "${LINK}" ]; then
    CURRENT=$(readlink -f "${LINK}" 2>/dev/null)
    NEW=$(readlink -f "${TARGET}" 2>/dev/null)
    [ "${CURRENT}" = "${NEW}" ] && exit 0
    rm -f "${LINK}"
elif [ -d "${LINK}" ]; then
    MIGRATED=0
    for item in "${LINK}"/* "${LINK}"/.[!.]*; do
        [ -e "${item}" ] || continue
        base=$(basename "${item}")
        [ -e "${TARGET}/${base}" ] && continue
        mv "${item}" "${TARGET}/" 2>/dev/null && MIGRATED=$((MIGRATED + 1))
    done
    if [ -n "$(ls -A "${LINK}" 2>/dev/null)" ]; then
        log_msg "客户端会话目录迁移未完成，暂不建立链接：${LINK}"
        exit 1
    fi
    rmdir "${LINK}" 2>/dev/null || { log_msg "客户端会话目录非空，暂不建立链接：${LINK}"; exit 1; }
    log_msg "已迁移 ${MIGRATED} 项客户端会话目录到 ${TARGET}"
else
    mkdir -p "$(dirname "${LINK}")" 2>/dev/null
fi

if [ ! -e "${LINK}" ]; then
    if ln -s "${TARGET}" "${LINK}" 2>/dev/null; then
        [ "${OWNER}" != "root" ] && chown -h "${OWNER}" "${LINK}" 2>/dev/null
        log_msg "客户端会话目录已指向 ${TARGET}"
    else
        log_msg "建立客户端会话目录链接失败：${LINK} -> ${TARGET}"
        exit 1
    fi
fi

exit 0
