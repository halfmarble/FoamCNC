#!/bin/bash
# The MIT License (MIT)
#
# Copyright (c) 2026 Halfmarble LLC
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in
# all copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
# THE SOFTWARE.
#
# site_bundle.sh — write a static copy of the app that a static host (GitHub
# Pages, for one) can serve.
#
#   scripts/site_bundle.sh <out>
#
# <out> must not exist, or be an empty folder. The bundle holds index.html (it
# redirects to web/), web/ without test/ and dev/, sheets/, and the fixture
# script the app fetches for its hash check. It refuses to run unless
# web/config.js sets PARK to true (the app then never reaches a machine), and
# it refuses a bundle that a Jekyll-based host would drop files from: a path
# part starting with "_" or ".", or one of Jekyll's default excludes.
set -euo pipefail

[ "$#" -eq 1 ] || { echo "usage: $0 <out>" >&2; exit 2; }
OUT="$1"

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"

if [ -e "$OUT" ]; then
    if [ ! -d "$OUT" ] || [ -n "$(ls -A "$OUT")" ]; then
        echo "ABORT: $OUT exists and is not an empty folder." >&2
        exit 1
    fi
fi

if ! grep -qxF 'export const PARK = true;' "$ROOT/web/config.js"; then
    echo "ABORT: web/config.js does not have the line 'export const PARK = true;'." >&2
    exit 1
fi

mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd -P)"

cat > "$OUT/index.html" <<'HTML'
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>FoamCNC</title>
<meta http-equiv="refresh" content="0; url=web/">
</head>
<body>
<p><a href="web/">FoamCNC</a></p>
</body>
</html>
HTML

mkdir -p "$OUT/web" "$OUT/sheets" "$OUT/fixture"
/usr/bin/rsync -a --exclude='.DS_Store' --exclude='/test/' --exclude='/dev/' --exclude='/local.js' "$ROOT/web/" "$OUT/web/"
if [ -e "$OUT/web/local.js" ]; then
    echo "ABORT: web/local.js (the local toggle) would reach the bundle." >&2
    find "$OUT" -mindepth 1 -delete
    exit 1
fi
find "$ROOT/sheets" -maxdepth 1 -type f -name '*.dxf' -exec /bin/cp -f {} "$OUT/sheets/" \;
/bin/cp -f "$ROOT/fixture/build_cnc_foam_fixture.py" "$OUT/fixture/build_cnc_foam_fixture.py"

# Jekyll drops paths whose parts start with "_" or ".", and its default excludes.
BAD="$(cd "$OUT" && find . -mindepth 1 \( -name '_*' -o -name '.*' -o -name 'Gemfile*' \) -print; \
       cd "$OUT" && find . -mindepth 1 -type d \( -name node_modules -o -path '*/vendor/bundle' -o -path '*/vendor/cache' \
           -o -path '*/vendor/gems' -o -path '*/vendor/ruby' \) -print)"
if [ -n "$BAD" ]; then
    echo "ABORT: the bundle is not usable; a static host would drop or mishandle:" >&2
    echo "$BAD" >&2
    find "$OUT" -mindepth 1 -delete
    exit 1
fi

COUNT="$(find "$OUT" -type f | wc -l | tr -d ' ')"
echo "bundle: $OUT"
echo "files: $COUNT"
echo "size: $(du -sh "$OUT" | cut -f1)"
