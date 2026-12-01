#!/usr/bin/env bash
set -eu

# The gate validates the tested merge independently of the planner.
test "$GITHUB_EVENT_NAME" = pull_request
test "$SCRAT_FORCE_FULL" = false
[[ -n "$SCRAT_BASE" && -n "$SCRAT_HEAD" ]]
test "$(git show -s --format=%P HEAD)" = "$SCRAT_BASE $SCRAT_HEAD"
test "$(git diff --no-ext-diff --no-renames --name-only HEAD^1 HEAD -- README.md)" = README.md
if ! git diff --no-ext-diff --no-renames --quiet HEAD^1 HEAD -- . ':(top,exclude,literal)README.md'; then
  echo "README-only plan would hide another changed path" >&2
  exit 1
fi
