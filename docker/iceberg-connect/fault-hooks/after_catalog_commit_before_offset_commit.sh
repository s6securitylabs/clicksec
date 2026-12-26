#!/usr/bin/env bash
exec "$(dirname "$0")/hook-control.sh" after_catalog_commit_before_offset_commit "$@"
