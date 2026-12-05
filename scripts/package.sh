#!/bin/sh
# Builds release/blokay-agent-linux-<arch>.tar.gz on the machine it runs on (CI runs it once per CPU, inside a glibc
# 2.31 container so the result works on Ubuntu 20.04+, Debian 11+, RHEL 9+, Amazon Linux 2023).
# Layout: blokay-agent/{VERSION, bin/{node,blokay-agent-admin}, app/{dist,node_modules,package.json},
#         blokay-agent.service, blokay-agent-update.{service,timer}, LICENSE}
set -eu

cd "$(dirname "$0")/.."
VERSION="${1:-$(node -p "require('./package.json').version")}"
case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) echo "unsupported $(uname -m)"; exit 1 ;; esac

pnpm install --frozen-lockfile
pnpm build

OUT=release/blokay-agent
rm -rf release && mkdir -p "$OUT/bin" "$OUT/app"
cp -R dist package.json "$OUT/app/"
cp pnpm-lock.yaml "$OUT/app/"
(cd "$OUT/app" && pnpm install --prod --frozen-lockfile --ignore-scripts=false && rm -f pnpm-lock.yaml)
cp "$(command -v node)" "$OUT/bin/node"
cp packaging/blokay-agent.service packaging/blokay-agent-update.service packaging/blokay-agent-update.timer LICENSE "$OUT/"
install -m 755 packaging/blokay-agent-admin "$OUT/bin/blokay-agent-admin"
echo "$VERSION" > "$OUT/VERSION"

# Smoke test: the bundled node loads the agent and its native modules.
"$OUT/bin/node" "$OUT/app/dist/agent/main.js" version
"$OUT/bin/node" -e "require('$PWD/$OUT/app/node_modules/isolated-vm')"

tar -C release -czf "release/blokay-agent-linux-$ARCH.tar.gz" blokay-agent
rm -rf "$OUT"
(cd release && sha256sum "blokay-agent-linux-$ARCH.tar.gz" > "blokay-agent-linux-$ARCH.tar.gz.sha256")
echo "release/blokay-agent-linux-$ARCH.tar.gz"
