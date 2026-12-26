#!/usr/bin/env bats

# Exercises BRAND-01 at the build/runtime seam: the freshly built reference
# image serves truthful ClickSec static chrome and matching runtime __ENV.js.
# Default/mismatch cases stay at the smaller registry/node-test layers; this
# additive smoke proves only the branded end-to-end path.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

setup_file() {
    local compose_json
    compose_json="$(docker compose config --format json)"
    REF_APP_PORT="$(printf '%s' "${compose_json}" | jq -r '.services.app.environment.HYPERDX_APP_PORT')"
    if [ -z "${REF_APP_PORT}" ] || [ "${REF_APP_PORT}" = "null" ]; then
        echo "❌ Error: could not resolve HYPERDX_APP_PORT from compose config" >&3
        return 1
    fi
    export REF_APP_PORT
}

@test "branding: SSR HTML title identifies ClickSec" {
    local html
    html="$(curl -fsS "http://${REF_API_HOST}:${REF_APP_PORT}/")"
    printf '%s' "${html}" | grep -Eq '<title[^>]*>ClickSec</title>'
}

@test "branding: initial HTML class identifies ClickSec" {
    local html
    html="$(curl -fsS "http://${REF_API_HOST}:${REF_APP_PORT}/")"
    printf '%s' "${html}" | grep -Eq '<html[^>]*class="[^"]*theme-clicksec[^"]*"'
}

@test "branding: initial HTML references a ClickSec favicon" {
    local html
    html="$(curl -fsS "http://${REF_API_HOST}:${REF_APP_PORT}/")"
    printf '%s' "${html}" | grep -Eq '/favicons/clicksec/'
}

@test "branding: runtime environment selects clicksec" {
    local runtime_env
    runtime_env="$(curl -fsS "http://${REF_API_HOST}:${REF_APP_PORT}/__ENV.js")"
    printf '%s' "${runtime_env}" \
        | sed -E 's/^window\.__ENV[[:space:]]*=[[:space:]]*//; s/;[[:space:]]*$//' \
        | jq -e '.NEXT_PUBLIC_THEME == "clicksec"' >/dev/null
}
