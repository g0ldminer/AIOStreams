#!/bin/bash
# Called in a disposable export of the exact commit to be published.
set -euo pipefail
version=$1
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-fork\.[0-9]+$ ]]
pnpm_version=$(node -p 'require("./package.json").packageManager.split("+")[0]')
[[ "$pnpm_version" =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+$ ]]
npx -y -p node@24 -p "$pnpm_version" sh -ec '
  pnpm install --frozen-lockfile
  pnpm -F core build
  pnpm -F core test
  pnpm -F @aiostreams/web test
  pnpm -F @aiostreams/web build:standalone
'
./packages/desktop/scripts/fetch-libs-macos.sh
(
  cd packages/desktop
  VERSION="$version" perl -0pi -e 's/^version = "[^"]*"/version = "$ENV{VERSION}"/m' Cargo.toml
  grep -Fx "version = \"$version\"" Cargo.toml
  cargo build --release
  cargo test --release
  cargo about generate --config about.toml --target aarch64-apple-darwin about.hbs -o target/third-party-licenses.html
  cargo about generate --config about.toml --target aarch64-apple-darwin --format json -o target/third-party-licenses.json
)
./packages/desktop/scripts/make-app-macos.sh "$version" stage
vpk pack --packId aiostreams-desktop --packVersion "$version" --packDir stage/AIOStreams.app \
  --mainExe aiostreams-desktop --packTitle AIOStreams --packAuthors AIOStreams \
  --channel osx-arm64 --runtime osx-arm64 --outputDir releases
mkdir out
name=aiostreams-desktop-osx-arm64
mv releases/*Setup.pkg "out/$name.pkg"
mv releases/*.nupkg releases/*.json releases/RELEASES-* out/
ditto -x -k releases/*Portable.zip check
app=check/AIOStreams.app
codesign --force --deep --sign - "$app"
codesign --verify --deep --strict "$app"
test "$(plutil -extract CFBundleVersion raw "$app/Contents/Info.plist")" = "$version"
grep -Fq 'https://github.com/g0ldminer/AIOStreams/releases/download' packages/desktop/app/src/updates.rs
ditto -c -k --keepParent "$app" "out/$name.zip"
unzip -tq "out/$name.zip"
pkgutil --expand "out/$name.pkg" expanded
