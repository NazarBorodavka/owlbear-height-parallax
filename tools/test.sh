#!/usr/bin/env bash
# The unit tests, as one command, so that what CI runs and what you run
# locally cannot drift apart.
#
# The globs are expanded by the shell rather than passed to node as
# directories. `node --test lib/ extension/` works on recent Node and
# fails on Node 22 with "Cannot find module .../lib" -- it treats the
# directory as a module to execute instead of a place to look for tests.
# That is exactly how this suite first broke in CI while passing locally,
# so the form that works everywhere is the one committed here.
#
# The panel smoke test is not included: it needs a browser.
# Run it with tests/run-panel-smoke.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
exec node --test lib/*.test.mjs extension/*.test.mjs
