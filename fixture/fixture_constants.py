#!/usr/bin/env python3
"""The fixture's constants (rail, clamp stations, toe, cams), read from build_cnc_foam_fixture.py's source, never
copied. Stdlib only; the web app reads the JSON this writes.

  (from the repo root)
  python3 fixture/fixture_constants.py --json web/fixture.json    # write the JSON (sorted keys, tuples as arrays)
  python3 fixture/fixture_constants.py --check web/fixture.json    # exit 1 if the JSON differs from the builder

The JSON carries builder_sha256, the SHA-256 of the builder's bytes, so a page or test can tell a stale file.
"""
import argparse, ast, hashlib, json, math, pathlib, sys

HERE = pathlib.Path(__file__).resolve().parent
FIXTURE_SRC = HERE / 'build_cnc_foam_fixture.py'


def fixture_constants(src=FIXTURE_SRC):
    """Evaluate the builder's top-level constant assignments (literals and arithmetic on earlier ones) without
    running it (it needs FreeCAD). Raises if a constant this script needs is missing."""
    env = {'round': round, 'math': math, 'max': max, 'min': min}
    tree = ast.parse(pathlib.Path(src).read_text())
    for node in tree.body:
        if not isinstance(node, ast.Assign):
            continue
        try:
            val = eval(compile(ast.Expression(node.value), str(src), 'eval'), dict(env))
        except Exception:
            continue
        for t in node.targets:
            if isinstance(t, ast.Name):
                env[t.id] = val
            elif isinstance(t, ast.Tuple) and all(isinstance(e, ast.Name) for e in t.elts):
                try:
                    for e, v in zip(t.elts, val, strict=True):
                        env[e.id] = v
                except (TypeError, ValueError):
                    pass
    need = ['BLANK_X', 'BLANK_Y', 'PX', 'PY', 'RW', 'RH', 'CLAMP_SET', 'TOE', 'CLAMP_W', 'BAR_T', 'BACK', 'SQUEEZE',
            'NOSE_MIN', 'CAM_D', 'CAM_COL_H', 'CAM_PLATE_T', 'CAM_LEVER', 'CAMS', 'CLAMPS', 'ZF_AT',
            'ZF_HOLE', 'ZF_FLOOR', 'ZF_TOP', 'ZF_LUG', 'SHOE_PAD', 'SHOE_CLR', 'SHOE_WALL', 'SHOE_CAP', 'SHOE_TOP',
            'TIP_LEN', 'TIP_TOE', 'TIP_BAR_Z', 'TIP_GRIP_AT', 'TIP_FENCE_BOLT', 'TIP_LEAN',
            'TIP_GRIP_BOLTS', 'TIP_GRIP_SEAT', 'TIP_GRIP_TOP', 'TIP_PAST', 'BALL_PROUD']
    missing = [k for k in need if k not in env]
    if missing:
        raise RuntimeError(f'{src}: constants not found: {missing}')
    return {k: env[k] for k in need}


def as_json_data(src=FIXTURE_SRC):
    """The constants plus builder_sha256, as plain JSON types (tuples become lists)."""
    d = dict(fixture_constants(src))
    d['builder_sha256'] = hashlib.sha256(pathlib.Path(src).read_bytes()).hexdigest()
    return json.loads(json.dumps(d))


def dumps(data):
    return json.dumps(data, sort_keys=True, indent=1) + '\n'


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument('--json', metavar='PATH', help='write the fixture JSON to PATH')
    g.add_argument('--check', metavar='PATH', help='exit 1 if PATH differs from what the builder source yields')
    ap.add_argument('--src', default=str(FIXTURE_SRC), help='builder source (default: build_cnc_foam_fixture.py)')
    a = ap.parse_args(argv)
    text = dumps(as_json_data(a.src))
    if a.json:
        pathlib.Path(a.json).write_text(text)
        print('wrote', a.json)
        return 0
    p = pathlib.Path(a.check)
    if not p.exists() or json.loads(p.read_text()) != json.loads(text):
        print(f'fixture_constants: {a.check} differs from {a.src}: regenerate with --json', file=sys.stderr)
        return 1
    print('fixture_constants: ok', a.check)
    return 0


if __name__ == '__main__':
    sys.exit(main())
