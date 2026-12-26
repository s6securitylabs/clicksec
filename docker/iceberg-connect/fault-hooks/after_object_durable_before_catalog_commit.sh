#!/usr/bin/env bash
exec "$(dirname "$0")/hook-control.sh" after_object_durable_before_catalog_commit "$@"
