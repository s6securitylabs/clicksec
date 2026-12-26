#!/usr/bin/env bats

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

@test "HDX-1453: JSON string body content should be parsed and stored as log attributes" {
    emit_otel_data "http://localhost:4318" "data/auto-parse/json-string"
    sleep 1
    assert_test_data "data/auto-parse/json-string"
}

@test "HDX-1453: OTEL map content should be stored as log attributes" {
    emit_otel_data "http://localhost:4318" "data/auto-parse/otel-map"
    sleep 1
    assert_test_data "data/auto-parse/otel-map"
}

@test "HDX-1453: all other content should skip storing values in log attributes" {
    emit_otel_data "http://localhost:4318" "data/auto-parse/default"
    sleep 1
    assert_test_data "data/auto-parse/default"
}

@test "#111: JSON in the text fills gaps but never replaces a field of the sender" {
    emit_otel_data "http://localhost:4318" "data/auto-parse/json-keeps-sender-fields"
    sleep 1
    assert_test_data "data/auto-parse/json-keeps-sender-fields"
}

@test "#111: a map as body fills gaps but never replaces a field of the sender" {
    emit_otel_data "http://localhost:4318" "data/auto-parse/map-keeps-sender-fields"
    sleep 1
    assert_test_data "data/auto-parse/map-keeps-sender-fields"
}

@test "#111: the text cannot set a clicksec.* name" {
    emit_otel_data "http://localhost:4318" "data/auto-parse/reserved-names"
    sleep 1
    assert_test_data "data/auto-parse/reserved-names"
}
