#!/bin/bash
# 构建豆包 CLI 的飞牛 fpk 安装包
set -e
cd "$(dirname "$0")/.."

echo "[build] 应用：$(grep '^appname' manifest | awk '{print $3}')  版本：$(grep '^version' manifest | awk '{print $3}')"

if [ ! -x app/runtime/doubao ]; then
    echo "[build] 错误：app/runtime 下缺少豆包 CLI 运行时" >&2
    exit 1
fi
if [ ! -x app/server/ttyd ]; then
    echo "[build] 错误：app/server 下缺少 ttyd" >&2
    exit 1
fi

chmod 755 cmd/* app/bin/* app/server/ttyd app/runtime/doubao
chmod 644 app/ui/index.html app/ui/config app/server/server.js app/server/chat-broker.js app/server/runtime-patch.js app/ui/images/*.png ICON.PNG ICON_256.PNG

# 开发者证书可选：没有证书时用 --nosign 出调试包（fnOS 手动安装可接受），
# 有证书时正常签名，避免在没配证书的环境上直接失败。
if fnpack cert status 2>/dev/null | grep -qi 'not configured'; then
    echo "[build] 未配置开发者证书，使用 --nosign 打调试包" >&2
    fnpack build --nosign
else
    fnpack build
fi

ls -lh doubao.fpk
echo "[build] 完成：$(pwd)/doubao.fpk"
