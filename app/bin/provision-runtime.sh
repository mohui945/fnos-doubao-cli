#!/bin/bash
# 在线安装包的运行时准备：从豆包官方 CDN 下载指定版本并校验 SHA-256。
#
# 仅当 app/runtime/doubao 不存在时使用（完整离线包不经过这里）。
# 已有的 ${TRIM_PKGVAR}/runtime/current 会保留；下载失败时应用仍可使用旧运行时。
# 用法：provision-runtime.sh [--wait]

set -u

VERSION="2.40.2"
SHA256="1266fa00c4dd03d70b78c112166616baf06a7dccfc7f217a02fd758c8f67997f"
ROOT_NAME="doubao-cli-${VERSION}-linux-x64"
URL="https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/${VERSION}/doubao-cli-${VERSION}-linux-x64-signed.tar.gz"

APP_DEST="${TRIM_APPDEST:-/var/apps/doubao/target}"
APP_VAR="${TRIM_PKGVAR:-/var/apps/doubao/var}"
RUNTIME_ROOT="${APP_VAR}/runtime"
CURRENT="${RUNTIME_ROOT}/current"
TARGET="${RUNTIME_ROOT}/${VERSION}"
LOG="${APP_VAR}/runtime-provision.log"
STATUS="${RUNTIME_ROOT}/provision-status"

mkdir -p "${RUNTIME_ROOT}" 2>/dev/null || true
log() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') - $1" >> "${LOG}" 2>/dev/null || true
}

# 离线包已自带运行时：无需联网。
if [ -x "${APP_DEST}/runtime/doubao" ]; then
    printf 'ready bundled\n' > "${STATUS}"
    exit 0
fi

if [ -x "${TARGET}/doubao" ]; then
    ln -sfn "${TARGET}" "${CURRENT}.tmp" 2>/dev/null || true
    mv -f "${CURRENT}.tmp" "${CURRENT}" 2>/dev/null || true
    printf 'ready %s\n' "${VERSION}" > "${STATUS}"
    exit 0
fi

# current 已是目标版本则无需重复下载；旧版本仅作为降级兜底，继续下载目标版本。
if [ -x "${CURRENT}/doubao" ] && grep -q "\"version\"[[:space:]]*:[[:space:]]*\"${VERSION}\"" "${CURRENT}/manifest.json" 2>/dev/null; then
    printf 'ready current %s\n' "${VERSION}" > "${STATUS}"
    exit 0
fi

if [ "${1:-}" = "--wait" ]; then
    for _ in $(seq 1 120); do
        [ -x "${CURRENT}/doubao" ] && { printf 'ready current\n' > "${STATUS}"; exit 0; }
        sleep 2
    done
fi

printf 'downloading %s\n' "${VERSION}" > "${STATUS}"
log "开始下载运行时 ${VERSION}"
TMP=$(mktemp -d "${RUNTIME_ROOT}/.provision-XXXXXX") || exit 1
ARCHIVE="${TMP}/runtime.tar.gz"

cleanup() { rm -rf "${TMP}" 2>/dev/null || true; }
trap cleanup EXIT

if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --connect-timeout 20 --max-time 1800 -o "${ARCHIVE}" "${URL}" >> "${LOG}" 2>&1
elif command -v wget >/dev/null 2>&1; then
    wget -O "${ARCHIVE}" "${URL}" >> "${LOG}" 2>&1
else
    log "缺少 curl/wget，无法下载运行时"
    printf 'error missing-downloader\n' > "${STATUS}"
    exit 1
fi

if [ $? -ne 0 ] || [ ! -s "${ARCHIVE}" ]; then
    log "运行时下载失败"
    printf 'error download-failed\n' > "${STATUS}"
    exit 1
fi

GOT=$(sha256sum "${ARCHIVE}" | awk '{print $1}')
if [ "${GOT}" != "${SHA256}" ]; then
    log "SHA-256 校验失败：${GOT}"
    printf 'error checksum-mismatch\n' > "${STATUS}"
    exit 1
fi

mkdir -p "${TMP}/unpacked"
if ! tar -xzf "${ARCHIVE}" -C "${TMP}/unpacked" >> "${LOG}" 2>&1; then
    log "运行时解包失败"
    printf 'error extract-failed\n' > "${STATUS}"
    exit 1
fi

STAGED="${TMP}/unpacked/${ROOT_NAME}"
if [ ! -x "${STAGED}/doubao" ]; then
    # 兼容压缩包顶层只有一个目录的情况。
    STAGED=$(find "${TMP}/unpacked" -mindepth 1 -maxdepth 1 -type d | head -n 1)
fi
if [ -z "${STAGED}" ] || [ ! -x "${STAGED}/doubao" ] || [ ! -f "${STAGED}/manifest.json" ]; then
    log "解包后未找到 doubao / manifest.json"
    printf 'error invalid-archive\n' > "${STATUS}"
    exit 1
fi

chmod 755 "${STAGED}/doubao" "${STAGED}/update" 2>/dev/null || true
rm -rf "${TARGET}"
mv "${STAGED}" "${TARGET}"
ln -sfn "${TARGET}" "${CURRENT}.tmp"
mv -f "${CURRENT}.tmp" "${CURRENT}"
printf 'ready %s\n' "${VERSION}" > "${STATUS}"
log "运行时 ${VERSION} 已就绪：${CURRENT}"
exit 0
