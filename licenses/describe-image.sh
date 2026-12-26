#!/bin/sh
# Writes into an image where its source is and which system packages it has.
#   describe-image.sh SOURCE_ADDRESS REVISION VERSION
set -eu
out=/licenses/clicksec
{
  echo "ClickSec is licensed under AGPL-3.0-only. This image was built from:"
  echo
  echo "Source:   ${1:-the build did not name an address}"
  echo "Revision: ${2:-the build did not name one}"
  echo "Version:  ${3:-the build did not name one}"
} > "$out/SOURCE.txt"
{
  if [ -f /lib/apk/db/installed ]; then
    echo "Alpine packages in this image: name, version, licence, build recipe."
    echo "The recipe names the source of the package. The licence texts are in licenses/."
    echo
    awk -F: '
      function show() { if (name) printf "%s %s | %s | https://gitlab.alpinelinux.org/alpine/aports/-/tree/%s (%s)\n", name, version, licence, commit, origin }
      { value = substr($0, 3) }
      $1 == "P" { name = value } $1 == "V" { version = value } $1 == "L" { licence = value }
      $1 == "c" { commit = value } $1 == "o" { origin = value }
      $0 == "" { show(); name = "" }
      END { show() }' /lib/apk/db/installed
  elif command -v dpkg-query >/dev/null; then
    echo "Debian or Ubuntu packages in this image: name, version, source package."
    echo "Their licences are in /usr/share/doc/NAME/copyright. The source comes with:"
    echo "apt-get source SOURCE=VERSION"
    echo
    dpkg-query -W -f='${Package} ${Version} | ${source:Package} ${source:Version}\n'
  fi
} > "$out/SYSTEM-PACKAGES.txt"
test -s "$out/LICENSE" && test -s "$out/NOTICE" && test "$(wc -l < "$out/SYSTEM-PACKAGES.txt")" -gt 5
