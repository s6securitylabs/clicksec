#!/bin/sh
set -eu

if [ "$#" -ne 5 ]; then
  echo "usage: $0 MODULE_DIR GO_RUNNER PROFILE GO_MOD_SHA256 GO_SUM_SHA256" >&2
  exit 2
fi

module_dir=$1
go_runner=$2
profile=$3
expected_mod_sha=$4
expected_sum_sha=$5

run_go() {
  sh "$go_runner" go "$@"
}

cd "$module_dir"

# Collector 0.167.0 needs at least these versions. Naming them here keeps an
# older one with a known security report from being picked without notice.
# Raise them together with the Collector.
dependencies='github.com/klauspost/compress@v1.20.5
golang.org/x/net@v0.64.0
golang.org/x/crypto@v0.60.0
golang.org/x/text@v0.44.0
google.golang.org/grpc@v1.85.0'
case "$profile" in
collector)
  dependencies="github.com/apache/thrift@v0.25.0
$dependencies"
  ;;
supervisor) ;;
*)
  echo "unknown dependency profile: $profile" >&2
  exit 2
  ;;
esac

# Word splitting is intentional: module paths and versions cannot contain
# whitespace.
# shellcheck disable=SC2086
run_go get $dependencies
run_go mod tidy

for dependency in $dependencies
do
  module=${dependency%@*}
  version=${dependency##*@}
  test "$(run_go list -m -f '{{.Version}}' "$module")" = "$version"
done

sha256sum go.mod go.sum
printf '%s  %s\n' "$expected_mod_sha" go.mod | sha256sum -c -
printf '%s  %s\n' "$expected_sum_sha" go.sum | sha256sum -c -
