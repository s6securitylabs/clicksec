#!/bin/sh
set -eu

AGE_VERSION=v1.3.2
AGE_REVISION=b74dce4cdbe35b5e5f66c06d9612b72f89028758
AGE_SOURCE_SHA=bc05c14997560754e4b03a3be4f39bce527802eeb45585ca1ae6ca088fe37994
AGE_X_CRYPTO_VERSION=v0.56.0
AGE_GO_MOD_SHA=c993cee8e71eb01fb7b2e2994cf4f0c4f1181eea1ae5008d2d968b2c7e001b43
AGE_GO_SUM_SHA=070290d7981323d6b300baed7d394d375d1a62e89d53f3626325c049b5bd7d15

target="${TARGETOS:?}/${TARGETARCH:?}"
case "$target" in
  linux/amd64) ;;
  *)
    echo 'Unsupported target' >&2
    exit 64
    ;;
esac

export GOTOOLCHAIN=local
archive="age-${AGE_REVISION}.tar.gz"
source_url="https://github.com/FiloSottile/age/archive/${AGE_REVISION}.tar.gz"
curl --fail --location --proto '=https' --tlsv1.2 --output "$archive" "$source_url"
printf '%s  %s\n' "$AGE_SOURCE_SHA" "$archive" | sha256sum -c -

mkdir -p /build/source
tar -xzf "$archive" -C /build/source --strip-components=1
cd /build/source

go get golang.org/x/crypto@"$AGE_X_CRYPTO_VERSION"
test "$(go list -m -f '{{.Version}}' golang.org/x/crypto)" = "$AGE_X_CRYPTO_VERSION"
go mod tidy
printf '%s  %s\n' "$AGE_GO_MOD_SHA" go.mod | sha256sum -c -
printf '%s  %s\n' "$AGE_GO_SUM_SHA" go.sum | sha256sum -c -
go test ./...

for command in age age-keygen; do
  cat > "cmd/$command/version.go" <<EOF
package main

func init() { Version = "$AGE_VERSION" }
EOF
  CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w' \
    -o "/build/$command" "./cmd/$command"
  test "$("/build/$command" --version)" = "$AGE_VERSION"
done

install -D -m 0555 /build/age /out/opt/clicksec/bin/age
install -D -m 0555 /build/age-keygen /out/opt/clicksec/bin/age-keygen
install -D -m 0444 LICENSE /out/opt/clicksec/licenses/age/LICENSE
