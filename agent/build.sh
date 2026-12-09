#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ -z "${VERSION:-}" ]; then
	if commit=$(git rev-parse --short HEAD 2>/dev/null); then
		VERSION=$commit
		if [ -n "$(git status --porcelain -- . 2>/dev/null)" ]; then
			VERSION="$commit-dirty"
		fi
	else
		VERSION=dev
	fi
fi
mkdir -p dist
for arch in amd64 arm64; do
	out="dist/glade-agent-linux-$arch"
	CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath \
		-ldflags "-s -w -X main.Version=$VERSION" -o "$out.$$" ./src
	mv -f "$out.$$" "$out"
	echo "dist/glade-agent-linux-$arch"
done
printf '%s\n' "$VERSION" > "dist/VERSION.$$"
mv -f "dist/VERSION.$$" dist/VERSION
