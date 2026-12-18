#!/usr/bin/env bash
# 构建巡影本地 PanSou 修复版镜像（补 32 个未注册插件）。
# 用法：deploy/build-pansou-local.sh [tag]
# 需要能访问 github.com（Docker 构建阶段会 clone 上游源码）。
set -euo pipefail
cd "$(dirname "$0")"
TAG="${1:-pansou-local:all32-web}"
docker build -f Dockerfile.pansou-local -t "$TAG" .
echo "built $TAG"
