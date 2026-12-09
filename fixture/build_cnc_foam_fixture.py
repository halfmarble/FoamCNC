#!/usr/bin/env python3
"""CNC foam fixture: a printed fence with the zero finder in its front-left corner, and swing toe clamps, for cutting the
14x8x5 shipping-box foam sheets (the DXFs in ../sheets/) on a desktop CNC router, screwed to its MDF spoilboard.

Design choices: the fence touches the blank and there is NO outer trim cut (blanks
knifed to 354.0 x 201.6 mm); clamps only, no tape; the rig screws into an MDF/wood spoilboard (17.5 mm); and cam
pushers on the back and right rails press each blank into the front-left datum corner.

Run with FreeCAD's bundled interpreter (FreeCADCmd ignores script files):
  /Applications/FreeCAD.app/Contents/Resources/bin/python fixture/build_cnc_foam_fixture.py [out_dir]
Default out_dir: fixture/stl/. It writes one STL per piece in print pose, plan.svg (top view, to
scale, with every sheet's pockets), and prints RESULT ok / RESULT FAIL (exit 0 / 1).
It also writes the web app's view meshes, coarse and in local frames, to web/rig/ (to
<out_dir>/rig/ when out_dir is given); web/rig.js says where each goes.

Frame: X0 Y0 = the datum corner (inside corner of the front and left rails) = the blank's front-left
corner = the DXF origin (import each DXF at 0,0, no flip, mm). Z0 = the spoilboard top.
The DXF outline is 354.6 x 202.2; the knifed blank 354.0 x 201.6 sits 0.6 mm short of it at the back
and right; the pockets keep their DXF positions, so their walls at the front and left edges are as
drawn and at the back and right 0.6 mm thinner (still at least 13.6 mm; least wall 14.22).

What is not checked on a real machine: every fit clearance below (0.15 dovetail, 0.3 nut trap, 0.4 bolt
hole, 3.4 hole for a 3.175 bit), the 0.6 mm clamp squeeze, and whether clamps alone hold the foam
against a 1-flute upcut bit (the slugs need CAM tabs, see docs/fixture.md).
"""
import sys, os, math, pathlib
import hashlib

HERE = pathlib.Path(__file__).resolve().parent
DXF_DIR = HERE.parent / 'sheets'
OUT = pathlib.Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else HERE / 'stl'

sys.path.append('/Applications/FreeCAD.app/Contents/Resources/lib')
import FreeCAD                      # before Part, or Part segfaults
import Part, Mesh, MeshPart
from FreeCAD import Vector as V

# ---- named constants (mm) ---------------------------------------------------------------
BLANK_X, BLANK_Y = 354.0, 201.6     # knifed blank (the alternative to a trim cut)
BLANK_OVER = 2.5                    # a blank up to this much oversize still drops in
PX, PY = BLANK_X + BLANK_OVER, BLANK_Y + BLANK_OVER   # fence inside: 356.5 x 204.1
RW, RH = 15.0, 6.0                  # rail width, height (under a 1/4 in sheet's 6.35, so a loosened clamp swings)
JX = (45.0, round((45.0 + (PX + RW - 60.0)) / 2, 2), PX + RW - 60.0)
JY = (45.0, PY + RW - 60.0)        # joints along the left/right rails
DT_NECK, DT_HEAD, DT_DEPTH, DT_CLR = 6.0, 9.0, 6.0, 0.15   # dovetail
CS_HOLE, CS_HEAD = 4.5, 9.0         # #8 / M4 countersunk wood screw, 90 degree head
NUT_AF, NUT_TRAP_H = 8.0 + 0.3, 4.3  # M5 hex nut (8.0 across flats, 4.0 thick), trap open at the bottom
BOLT_HOLE = 5.5                     # M5 clearance
CLAMP_SET = 8.0                     # clamp bolt axis behind the rail face: > CLAMP_W/2, so a clamp parked
                                    # along the rail clears the blank
TOE = 11.0                          # toe reach past the rail's inner face
CLAMP_W, BAR_T = 14.0, 6.0
HEEL_L = 4.0                        # heel length, at the clamp's back end
BACK = 7.0                          # bar runs this far behind the bolt axis: RW - CLAMP_SET, heel on the rail
SQUEEZE = 0.6                       # foam compressed under the toe when the clamp is tight
NOSE_MIN = 1.0
SHEETS = {'quarter': 6.35, 'half': 12.70}
CLEAR_MIN = 2.0                     # least gap from a toe's footprint to any pocket, every sheet
# zero finder, built into corner_FL: a lug outside the outer corner with a
# 45 degree cone that leads the 3.175 bit into a through bore; X/Y and Z0 are both set there
ZF_HOLE, ZF_AT = 3.4, -(RW + 10.0)  # the bore, and its X = Y: X-25 Y-25 from the datum corner
ZF_FLOOR = 2.0                      # the bore runs straight from the spoilboard to this height, then the cone opens
ZF_TOP = round(ZF_HOLE + 2 * (RH - ZF_FLOOR), 3)   # the cone's diameter at the rail top: 11.4
ZF_LUG = (ZF_AT - 12.0, ZF_AT + 18.0)   # the lug's span in X and in Y: 30 x 30, 8 of it inside the corner square
ZF_CHAM = 4.0                       # chamfer legs on the lug's three free corners
ZF_GROOVE_W, ZF_GROOVE_D = 0.8, 0.6  # four sight grooves pointing at the bore: width, depth
ZF_GROOVE_R = (0.8, 4.0)            # they start and end this far outside the cone's top edge
# eccentric cam pushers: a column of radius CAM_R whose centre sits CAM_E off the pivot screw; the pivot is
# CAM_D behind the rail face, so a half turn moves the contact from CAM_R-CAM_E-CAM_D to CAM_R+CAM_E-CAM_D
# past the face (-0.2 .. 3.8 mm: a blank from 2.5 mm oversize to 1.0 mm undersize, pushed 0.3 mm home)
CAM_R, CAM_E, CAM_D = 6.0, 2.0, 4.2
CAM_NOTCH = CAM_R + CAM_E + 0.5     # round notch through the rail, centred on the pivot
CAM_COL_H, CAM_PLATE_T = 14.0, 3.0  # column height; lever plate on top, above a 1/2 in sheet (12.7)
CAM_LEVER = 12.0                    # lever reach from the pivot (its round end adds 3)
CAM_HOLE = 4.6                      # #8 pan-head wood screw, 1-1/4 in
CAMS = [('back', 80.0), ('back', 275.0), ('right', 76.0)]

# clamp stations: (rail, coordinate along it)
CLAMPS = [('front', 15.0), ('front', 111.0), ('front', 245.0), ('front', PX - 15.0),
          ('back', 15.0), ('back', 111.0), ('back', 245.0), ('back', PX - 15.0),
          ('left', 102.0), ('right', 102.0)]
# countersunk screws: (rail, coordinate along it); corners get one at the corner square too
SCREWS = [('front', 30.0), ('front', 62.0), ('front', 160.0), ('front', 196.0), ('front', 294.0), ('front', PX - 30.0),
          ('back', 30.0), ('back', 62.0), ('back', 160.0), ('back', 196.0), ('back', 294.0), ('back', PX - 30.0),
          ('left', 30.0), ('left', 60.0), ('left', 145.0), ('left', PY - 30.0),
          ('right', 30.0), ('right', 60.0), ('right', 145.0), ('right', PY - 30.0)]
CORNER_SCREWS = [(-RW / 2, -RW / 2), (PX + RW / 2, -RW / 2), (-RW / 2, PY + RW / 2), (PX + RW / 2, PY + RW / 2)]

fails = []
def check(ok, msg):
    print(('  ok   ' if ok else '  FAIL ') + msg)
    if not ok: fails.append(msg)

def box(x0, y0, z0, x1, y1, z1):
    return Part.makeBox(x1 - x0, y1 - y0, z1 - z0, V(x0, y0, z0))

def prism(pts, z0, z1):
    w = Part.makePolygon([V(x, y, z0) for x, y in pts] + [V(pts[0][0], pts[0][1], z0)])
    return Part.Face(w).extrude(V(0, 0, z1 - z0))

def rail_point(rail, s, inset):
    """XY of a point `s` along `rail`, `inset` mm behind the rail's inner face (outward)."""
    return {'front': (s, -inset), 'back': (s, PY + inset), 'left': (-inset, s), 'right': (PX + inset, s)}[rail]

def rail_dir(rail):            # unit vector pointing from the rail into the pocket
    return {'front': (0, 1), 'back': (0, -1), 'left': (1, 0), 'right': (-1, 0)}[rail]

# ---- the fence ring and its pieces -------------------------------------------------------
ring = box(-RW, -RW, 0, PX + RW, PY + RW, RH).cut(box(0, 0, -1, PX, PY, RH + 1))

def dovetail(rail, c, grow=0.0):
    """Tab pointing toward +along at joint coordinate c on `rail`; grow>0 gives the socket."""
    vc = -RW / 2 if rail in ('front', 'left') else (PY if rail == 'back' else PX) + RW / 2
    pts = [(c - 0.5, -DT_NECK / 2), (c + DT_DEPTH, -DT_HEAD / 2), (c + DT_DEPTH, DT_HEAD / 2), (c - 0.5, DT_NECK / 2)]
    if rail in ('front', 'back'): pts = [(u, vc + v) for u, v in pts]
    else: pts = [(vc + v, u) for u, v in pts]
    f = Part.Face(Part.makePolygon([V(x, y, 0) for x, y in pts] + [V(pts[0][0], pts[0][1], 0)]))
    if grow: f = f.makeOffset2D(grow, join=2)
    return f.extrude(V(0, 0, RH)).translate(V(0, 0, 0)) if not grow else \
        f.translate(V(0, 0, -1)).extrude(V(0, 0, RH + 2))

BIG = 1000.0
pieces = {}
# corners: regions of the ring, with tab (+) / socket (-) per joint they touch
x_lo, x_hi = JX[0], JX[-1]
y_lo, y_hi = JY[0], JY[-1]
regions = {
    'corner_FL': (box(-BIG, -BIG, -1, x_lo, y_lo, RH + 1), [('front', x_lo, +1), ('left', y_lo, +1)]),
    'corner_FR': (box(x_hi, -BIG, -1, BIG, y_lo, RH + 1), [('front', x_hi, -1), ('right', y_lo, +1)]),
    'corner_BL': (box(-BIG, y_hi, -1, x_lo, BIG, RH + 1), [('back', x_lo, +1), ('left', y_hi, -1)]),
    'corner_BR': (box(x_hi, y_hi, -1, BIG, BIG, RH + 1), [('back', x_hi, -1), ('right', y_hi, -1)]),
    'front_1': (box(JX[0], -BIG, -1, JX[1], 0, RH + 1), [('front', JX[0], -1), ('front', JX[1], +1)]),
    'front_2': (box(JX[1], -BIG, -1, JX[2], 0, RH + 1), [('front', JX[1], -1), ('front', JX[2], +1)]),
    'back_1': (box(JX[0], PY, -1, JX[1], BIG, RH + 1), [('back', JX[0], -1), ('back', JX[1], +1)]),
    'back_2': (box(JX[1], PY, -1, JX[2], BIG, RH + 1), [('back', JX[1], -1), ('back', JX[2], +1)]),
    'left_1': (box(-BIG, JY[0], -1, 0, JY[1], RH + 1), [('left', JY[0], -1), ('left', JY[1], +1)]),
    'right_1': (box(PX, JY[0], -1, BIG, JY[1], RH + 1), [('right', JY[0], -1), ('right', JY[1], +1)]),
}

def hole_cutters():
    cut = []
    for rail, s in CLAMPS:
        x, y = rail_point(rail, s, CLAMP_SET)
        a0 = 0 if rail in ('front', 'back') else 30          # a flat, not a corner, toward the blank
        hexagon = [(x + NUT_AF / math.sqrt(3) * math.cos(math.radians(a0 + 60 * k)),
                    y + NUT_AF / math.sqrt(3) * math.sin(math.radians(a0 + 60 * k))) for k in range(6)]
        cut.append(prism(hexagon, -1, NUT_TRAP_H))
        cut.append(Part.makeCylinder(BOLT_HOLE / 2, RH + 2, V(x, y, -1)))
    for rail, s in CAMS:
        x, y = rail_point(rail, s, CAM_D)
        cut.append(Part.makeCylinder(CAM_NOTCH, RH + 2, V(x, y, -1)))
    pts = [rail_point(r, s, RW / 2) for r, s in SCREWS] + CORNER_SCREWS
    for x, y in pts:
        cut.append(Part.makeCylinder(CS_HOLE / 2, RH + 2, V(x, y, -1)))
        d = (CS_HEAD - CS_HOLE) / 2
        cut.append(Part.makeCone(CS_HOLE / 2, CS_HEAD / 2 + 0.5, d + 0.5, V(x, y, RH - d)))
    return cut, pts

cutters, screw_pts = hole_cutters()
print('fence', f'inside {PX} x {PY}, rails {RW} x {RH}, joints x {JX} y {JY}')
for name, (region, joints) in regions.items():
    s = ring.common(region)
    for rail, c, sign in joints:
        if sign > 0: s = s.fuse(dovetail(rail, c).common(ring))
    for rail, c, sign in joints:
        if sign < 0: s = s.cut(dovetail(rail, c, DT_CLR))
    for c in cutters: s = s.cut(c)
    s = s.removeSplitter()
    pieces[name] = s

# pieces must tile the ring: no overlap, and the union (plus clearances) close to the ring's volume
vol_sum = sum(p.Volume for p in pieces.values())
holes = ring
for c in cutters: holes = holes.cut(c)
for n, p in pieces.items():
    check(p.isValid() and len(p.Solids) == 1, f'{n}: one valid solid ({len(p.Solids)}), volume {p.Volume:.0f} mm3, '
          f'bbox {p.BoundBox.XLength:.1f} x {p.BoundBox.YLength:.1f} x {p.BoundBox.ZLength:.1f}')
    check(max(p.BoundBox.XLength, p.BoundBox.YLength) <= 175.0, f'{n}: fits a 180 mm printer bed (<=175 mm)')
names = list(pieces)
ov = 0.0
for i in range(len(names)):
    for j in range(i + 1, len(names)):
        a, b = pieces[names[i]], pieces[names[j]]
        if a.BoundBox.intersect(b.BoundBox): ov += a.common(b).Volume
check(ov < 1e-3, f'pieces do not overlap (common volume {ov:.4f} mm3)')
clr_vol = holes.Volume - vol_sum
expect = 0.0
for region, joints in regions.values():
    for rail, c, sign in joints:
        if sign < 0:                  # the socket side: clearance = (socket - tab) inside this piece's region
            expect += dovetail(rail, c, DT_CLR).cut(dovetail(rail, c)).common(ring).common(region).Volume
check(abs(clr_vol - expect) < 1.0, f'ring minus holes {holes.Volume:.0f} = pieces {vol_sum:.0f} + dovetail clearance '
      f'{clr_vol:.1f} mm3 (expected {expect:.1f}: no gap between pieces)')

# ---- clamps --------------------------------------------------------------------------------
def clamp(T):
    """Local frame: bolt axis at x=y=0, +x into the pocket, z=0 rail top. Rail face at x=CLAMP_SET."""
    nose_bot = T - SQUEEZE - RH
    bar_bot = max(0.0, nose_bot + NOSE_MIN)
    s = box(-BACK, -CLAMP_W / 2, bar_bot, CLAMP_SET + TOE, CLAMP_W / 2, bar_bot + BAR_T)
    nose_x0 = CLAMP_SET + 1.0 if nose_bot < 0 else CLAMP_SET + 0.5
    s = s.fuse(box(nose_x0, -CLAMP_W / 2, nose_bot, CLAMP_SET + TOE, CLAMP_W / 2, bar_bot + 0.5))
    if bar_bot > 0:
        s = s.fuse(box(-BACK, -CLAMP_W / 2, 0, -BACK + HEEL_L, CLAMP_W / 2, bar_bot + 0.5))
    s = s.cut(Part.makeCylinder(BOLT_HOLE / 2, 50, V(0, 0, -20)))
    s = s.removeSplitter()
    return s, nose_bot, bar_bot

clamp_parts = {}
for key, T in SHEETS.items():
    s, nb, bb = clamp(T)
    head_z = RH + bb + BAR_T                       # absolute z of the bolt head's seat
    bolt = max(L for L in (10, 12, 14, 16, 18, 20, 25) if head_z - L >= 0.0)   # tip stays above the MDF
    engaged = min(NUT_TRAP_H, RH) - max(head_z - bolt, NUT_TRAP_H - 4.0)
    check(s.isValid() and len(s.Solids) == 1, f'clamp_{key} ({T} mm sheet): one valid solid, nose {nb:+.2f} / bar {bb:.2f} '
          f'above rail top; foam squeezed {SQUEEZE} mm; bolt M5x{bolt}, tip z {head_z - bolt:.1f}, '
          f'{engaged:.1f} mm in the nut (nut pulled to the trap roof)')
    check(engaged >= 2.5, f'clamp_{key}: M5x{bolt} engages the nut by at least 2.5 mm')
    check(BACK <= RW - CLAMP_SET + 1e-9, f'clamp_{key}: heel lies on the rail top ({RW - CLAMP_SET - BACK:.1f} mm in from its outer face)')
    clamp_parts[key] = (s, bolt)

# ---- zero finder: a lug on corner_FL, a cone over a through bore ---------------------------------
# after the tiling checks above (the lug is outside the ring); corner_FL from here on is the piece with its lug
fl_ring = pieces['corner_FL']
zlo, zhi = ZF_LUG
lug = box(zlo, zlo, 0, zhi, zhi, RH)
for cx, cy in ((zlo, zlo), (zlo, zhi), (zhi, zlo)):          # the three free corners; (zhi, zhi) is inside the corner square
    sx, sy = (1 if cx == zlo else -1), (1 if cy == zlo else -1)
    lug = lug.cut(prism([(cx - sx, cy - sy), (cx + (ZF_CHAM + 1) * sx, cy - sy), (cx - sx, cy + (ZF_CHAM + 1) * sy)], -1, RH + 1))
lug_area = (zhi - zlo) ** 2 - 3 * ZF_CHAM ** 2 / 2
check(abs(lug.Volume - lug_area * RH) < 1e-6, f'zero lug: {zhi - zlo:g} x {zhi - zlo:g}, x and y {zlo:g} to {zhi:g}, three {ZF_CHAM:g} mm chamfers '
      f'(volume {lug.Volume:.1f} = {lug_area:g} x {RH:g})')
outside = lug.cut(ring)                                      # what the lug adds to the piece, before any hole
fl = fl_ring.fuse(lug)
for c in cutters:                                            # the corner screw's hole and countersink reach into the lug
    if c.BoundBox.intersect(lug.BoundBox): fl = fl.cut(c); outside = outside.cut(c)
zr, zt = ZF_HOLE / 2, ZF_TOP / 2
fl = fl.cut(Part.makeCylinder(zr, RH + 2, V(ZF_AT, ZF_AT, -1)))
fl = fl.cut(Part.makeCone(zr, zt + 0.01, RH - ZF_FLOOR + 0.01, V(ZF_AT, ZF_AT, ZF_FLOOR)))
ga, gb = zt + ZF_GROOVE_R[0], zt + ZF_GROOVE_R[1]
for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
    if dx: g0 = sorted((ZF_AT + dx * ga, ZF_AT + dx * gb)); g1 = [ZF_AT - ZF_GROOVE_W / 2, ZF_AT + ZF_GROOVE_W / 2]
    else: g0 = [ZF_AT - ZF_GROOVE_W / 2, ZF_AT + ZF_GROOVE_W / 2]; g1 = sorted((ZF_AT + dy * ga, ZF_AT + dy * gb))
    fl = fl.cut(box(g0[0], g1[0], RH - ZF_GROOVE_D, g0[1], g1[1], RH + 1))
fl_clean = fl.copy().removeSplitter()
check(fl_clean.isValid() and fl.cut(fl_clean).Volume + fl_clean.cut(fl).Volume < 1e-6,
      'corner_FL with its lug: removeSplitter changed nothing (symmetric difference 0)')
fl = fl_clean
h = RH - ZF_FLOOR
seat_vol = math.pi * zr ** 2 * ZF_FLOOR + math.pi * h / 3 * (zr ** 2 + zr * zt + zt ** 2) + \
    4 * ZF_GROOVE_W * (gb - ga) * ZF_GROOVE_D
expect_fl = fl_ring.Volume + outside.Volume - seat_vol
check(fl.isValid() and len(fl.Solids) == 1 and abs(fl.Volume - expect_fl) < 0.5,
      f'corner_FL with its lug: one valid solid, volume {fl.Volume:.1f} (ring part {fl_ring.Volume:.1f} + lug outside the ring '
      f'{outside.Volume:.1f} - seat {seat_vol:.1f} = {expect_fl:.1f})')
fb = fl.BoundBox
check(abs(fb.XMin - zlo) < 1e-6 and abs(fb.YMin - zlo) < 1e-6 and max(fb.XLength, fb.YLength) <= 175.0,
      f'corner_FL with its lug: bbox {fb.XLength:.1f} x {fb.YLength:.1f} x {fb.ZLength:.1f}, fits a 180 mm printer bed (<=175 mm)')
ov_fl = sum(fl.common(p).Volume for n, p in pieces.items() if n != 'corner_FL' and fl.BoundBox.intersect(p.BoundBox))
check(ov_fl < 1e-3, f'corner_FL with its lug overlaps no other piece (common volume {ov_fl:.4f} mm3)')
edge = min(ZF_AT - zlo, zhi - ZF_AT) - gb                    # from a groove's end to the lug's nearest edge
to_ring = -RW - (ZF_AT + gb)                                 # from a groove's end to the rail's outer face
to_screw = math.dist((ZF_AT, ZF_AT), CORNER_SCREWS[0]) - CS_HEAD / 2 - zt
check(edge >= 2.0 and to_ring > 0 and to_screw >= 2.0 and ZF_FLOOR >= 2.0 and ZF_GROOVE_R[0] > 0,
      f'zero seat: bore D{ZF_HOLE:g} at X{ZF_AT:g} Y{ZF_AT:g}, straight for {ZF_FLOOR:g} mm, cone D{ZF_TOP:g} at the top (45 degrees); '
      f'grooves end {edge:.1f} mm from the lug edge and {to_ring:.1f} short of the rail; cone to the corner screw head {to_screw:.1f} mm')
pieces['corner_FL'] = fl

# ---- cam pusher ----------------------------------------------------------------------------
# local frame: pivot at the origin, +x toward the blank, the column's centre at (CAM_E, 0) = most push;
# the lever points to -x, so the lever pointing away from the blank means full push
cam = Part.makeCylinder(CAM_R, CAM_COL_H + 0.5, V(CAM_E, 0, 0))
plate = Part.makeCylinder(CAM_R, CAM_PLATE_T, V(CAM_E, 0, CAM_COL_H)).fuse(
    box(-CAM_LEVER, -3.0, CAM_COL_H, CAM_E, 3.0, CAM_COL_H + CAM_PLATE_T)).fuse(
    Part.makeCylinder(3.0, CAM_PLATE_T, V(-CAM_LEVER, 0, CAM_COL_H)))
cam = cam.fuse(plate).cut(Part.makeCylinder(CAM_HOLE / 2, 50, V(0, 0, -10))).removeSplitter()
reach_lo, reach_hi = CAM_R - CAM_E - CAM_D, CAM_R + CAM_E - CAM_D
check(cam.isValid() and len(cam.Solids) == 1, f'cam: one valid solid; contact {reach_lo:+.1f} .. {reach_hi:+.1f} mm past the rail face '
      f'over a half turn; column {CAM_COL_H} mm, lever plate z {CAM_COL_H}-{CAM_COL_H + CAM_PLATE_T}')
check(reach_lo <= 0.0 and reach_hi >= BLANK_OVER + 1.0 + 0.3,
      f'cam: reaches from the rail face to {BLANK_OVER + 1.3} mm in (a 1.0 mm undersize blank pushed 0.3 mm home)')
check(CAM_R + CAM_E < CAM_NOTCH and CAM_D + CAM_NOTCH <= RW - 2.0,
      f'cam: turns inside its notch (r {CAM_NOTCH}); back wall {RW - CAM_D - CAM_NOTCH:.1f} mm')
check(CAM_COL_H >= max(SHEETS.values()) + 1.0, f'cam: lever plate clears a {max(SHEETS.values())} mm sheet by {CAM_COL_H - max(SHEETS.values()):.1f} mm')

# ---- clearance: every toe footprint against every pocket of every sheet ---------------------
def read_polys(p):
    t = p.read_text().splitlines()
    pairs = [(t[i].strip(), t[i + 1].strip()) for i in range(0, len(t) - 1, 2)]
    polys, cur, inv, x = [], None, False, None
    for c, v in pairs:
        if c == '0':
            if v == 'POLYLINE': cur = []; inv = False
            elif v == 'VERTEX': inv = True
            elif v == 'SEQEND' and cur is not None: polys.append(cur); cur = None; inv = False
        elif inv and c == '10': x = float(v)
        elif inv and c == '20': cur.append((x, float(v)))
    return polys

def seg_rect_dist(a, b, r):
    (x0, y0, x1, y1) = r
    n = max(2, int(math.dist(a, b) / 0.1) + 1)
    best = 1e9
    for k in range(n):
        t = k / (n - 1)
        px, py = a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t
        dx = max(x0 - px, 0, px - x1); dy = max(y0 - py, 0, py - y1)
        best = min(best, math.hypot(dx, dy))
    return best

def footprint(rail, s):
    w = CLAMP_W / 2
    return {'front': (s - w, 0, s + w, TOE), 'back': (s - w, PY - TOE, s + w, PY),
            'left': (0, s - w, TOE, s + w), 'right': (PX - TOE, s - w, PX, s + w)}[rail]

dxfs = sorted(DXF_DIR.glob('layer-*.dxf'))
check(len(dxfs) == 11, f'{len(dxfs)} sheet DXFs read from {DXF_DIR.relative_to(HERE.parent)}')
worst = {}
for f in dxfs:
    polys = read_polys(f)
    outer = polys[0]
    xs = [p[0] for p in outer]; ys = [p[1] for p in outer]
    check(abs(min(xs)) < 1e-6 and abs(min(ys)) < 1e-6 and abs(max(xs) - 354.6) < 1e-6 and abs(max(ys) - 202.2) < 1e-6,
          f'{f.name}: outline 0,0 to 354.6 x 202.2 ({len(polys) - 1} pockets)')
    for rail, s in CLAMPS:
        r = footprint(rail, s)
        d = min((seg_rect_dist(pl[i], pl[(i + 1) % len(pl)], r) for pl in polys[1:] for i in range(len(pl))), default=1e9)
        k = (rail, s)
        if d < worst.get(k, (1e9, ''))[0]: worst[k] = (d, f.name)
for (rail, s), (d, fn) in worst.items():
    check(d >= CLEAR_MIN, f'clamp {rail} {s:.1f}: toe footprint {d:.2f} mm from the nearest pocket ({fn})')

# features must not crowd each other on a rail
feats = [(rail_point(r, s, CLAMP_SET), 'clamp', NUT_AF / math.sqrt(3)) for r, s in CLAMPS] + \
        [(rail_point(r, s, CAM_D), 'cam', CAM_NOTCH) for r, s in CAMS] + \
        [((x, y), 'screw', CS_HEAD / 2) for x, y in screw_pts]
joints = [(rail_point(r, c, RW / 2), DT_DEPTH + 1) for r in ('front', 'back') for c in JX] + \
         [(rail_point(r, c, RW / 2), DT_DEPTH + 1) for r in ('left', 'right') for c in JY]
least = 1e9
for i in range(len(feats)):
    for j in range(i + 1, len(feats)):
        (p, _, ri), (q, _, rj) = feats[i], feats[j]
        least = min(least, math.dist(p, q) - ri - rj)
for p, _, ri in feats:
    for q, rj in joints:
        least = min(least, math.dist(p, q) - ri - rj)
check(least >= 2.0, f'holes, nut traps, cam notches and dovetails at least 2.0 mm apart (least {least:.2f} mm)')
def clamp_rect(rail, s):
    """Footprint of a clamp bar tightened square to its rail."""
    cx, cy = rail_point(rail, s, CLAMP_SET)
    ux, uy = rail_dir(rail)
    a, b = (cx - ux * BACK, cy - uy * BACK), (cx + ux * (CLAMP_SET + TOE), cy + uy * (CLAMP_SET + TOE))
    if ux: return (min(a[0], b[0]), cy - CLAMP_W / 2, max(a[0], b[0]), cy + CLAMP_W / 2)
    return (cx - CLAMP_W / 2, min(a[1], b[1]), cx + CLAMP_W / 2, max(a[1], b[1]))
def pt_rect(p, r):
    return math.hypot(max(r[0] - p[0], 0, p[0] - r[2]), max(r[1] - p[1], 0, p[1] - r[3]))
sweep = min((pt_rect(rail_point(rc, sc, CAM_D), clamp_rect(rk, sk)) - (CAM_LEVER + 3.0), rc, sc, rk, sk)
            for rc, sc in CAMS for rk, sk in CLAMPS)
check(sweep[0] >= 2.0, f'cam levers clear every clamp bar (clamps square to the rail) by at least 2.0 mm '
      f'(least {sweep[0]:.2f}: cam {sweep[1]} {sweep[2]} to clamp {sweep[3]} {sweep[4]})')

# ---- export in print pose, then check each mesh --------------------------------------------
OUT.mkdir(parents=True, exist_ok=True)
def export(shape, name):
    bb = shape.BoundBox
    s = shape.copy().translate(V(-bb.XMin, -bb.YMin, -bb.ZMin))
    m = Mesh.Mesh(s.tessellate(0.02))
    p = OUT / f'{name}.stl'
    m.write(str(p))
    m2 = Mesh.Mesh(str(p))
    check(m2.isSolid() and not m2.hasNonManifolds() and not m2.hasSelfIntersections() and m2.CountFacets > 0
          and abs(m2.Volume - shape.Volume) / shape.Volume < 0.002,
          f'{p.name}: closed mesh, {m2.CountFacets} facets, volume {m2.Volume:.0f} (solid {shape.Volume:.0f})')

for n, p in pieces.items(): export(p, f'Fence_{n}')
for key, (s, bolt) in clamp_parts.items():
    export(s.copy().rotate(V(0, 0, 0), V(1, 0, 0), 180), f'Clamp_{key}_inch_M5x{bolt}')
export(cam.copy().rotate(V(0, 0, 0), V(1, 0, 0), 180), 'CamPusher')

# ---- plan.svg: top view, to scale ----------------------------------------------------------
SC = 2.2
SVG_M = 10.0 + max(0.0, -ZF_LUG[0] - RW)     # left and bottom margin: room for the zero lug
def tx(x): return (x + RW + SVG_M) * SC
def ty(y): return (PY + RW + 10 - y) * SC
Wsvg, Hsvg = (PX + 2 * RW + SVG_M + 10) * SC, (PY + 2 * RW + SVG_M + 50) * SC
o = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {Wsvg:.0f} {Hsvg:.0f}" width="{Wsvg:.0f}" '
     f'font-family="Helvetica" font-size="11"><rect width="100%" height="100%" fill="#f6f3ec"/>']
o.append(f'<rect x="{tx(0)}" y="{ty(BLANK_Y)}" width="{BLANK_X*SC}" height="{BLANK_Y*SC}" fill="#4a4f55"/>')
for f in dxfs:
    for pl in read_polys(f)[1:]:
        d = 'M' + ' L'.join(f'{tx(x):.1f},{ty(y):.1f}' for x, y in pl) + 'Z'
        o.append(f'<path d="{d}" fill="none" stroke="#c9ced4" stroke-width="0.6" opacity="0.7"/>')
for n, p in pieces.items():
    sec = p.slice(V(0, 0, 1), RH / 2)
    for w in sec:
        pts = [v.Point for v in w.OrderedVertexes] if hasattr(w, 'OrderedVertexes') else []
        d = 'M' + ' L'.join(f'{tx(q.x):.1f},{ty(q.y):.1f}' for q in w.discretize(Deflection=0.05)) + 'Z'
        o.append(f'<path d="{d}" fill="#e8742a" stroke="#9c4612" stroke-width="0.8"/>')
for rail, s in CLAMPS:
    x0, y0, x1, y1 = footprint(rail, s)
    cx, cy = rail_point(rail, s, CLAMP_SET)
    ux, uy = rail_dir(rail)
    bx0, by0 = cx - ux * BACK, cy - uy * BACK
    bx1, by1 = cx + ux * (CLAMP_SET + TOE), cy + uy * (CLAMP_SET + TOE)
    xa, xb = sorted((bx0, bx1)) if ux else (cx - CLAMP_W / 2, cx + CLAMP_W / 2)
    ya, yb = sorted((by0, by1)) if uy else (cy - CLAMP_W / 2, cy + CLAMP_W / 2)
    o.append(f'<rect x="{tx(xa):.1f}" y="{ty(yb):.1f}" width="{(xb-xa)*SC:.1f}" height="{(yb-ya)*SC:.1f}" fill="#2a9de8" opacity="0.85" stroke="#135a8a"/>')
    o.append(f'<circle cx="{tx(cx):.1f}" cy="{ty(cy):.1f}" r="{BOLT_HOLE/2*SC:.1f}" fill="#fff"/>')
for rail, s in CAMS:
    px_, py_ = rail_point(rail, s, CAM_D)
    ux, uy = rail_dir(rail)
    o.append(f'<circle cx="{tx(px_ + ux * CAM_E):.1f}" cy="{ty(py_ + uy * CAM_E):.1f}" r="{CAM_R*SC:.1f}" fill="#2e8b57" stroke="#14532d"/>')
    o.append(f'<circle cx="{tx(px_):.1f}" cy="{ty(py_):.1f}" r="{CAM_HOLE/2*SC:.1f}" fill="#fff"/>')
o.append(f'<circle cx="{tx(ZF_AT):.1f}" cy="{ty(ZF_AT):.1f}" r="{ZF_TOP/2*SC:.1f}" fill="#e8742a" stroke="#fff" stroke-width="1.2"/>')
o.append(f'<circle cx="{tx(ZF_AT):.1f}" cy="{ty(ZF_AT):.1f}" r="{ZF_HOLE/2*SC:.1f}" fill="#fff"/>')
o.append(f'<circle cx="{tx(0)}" cy="{ty(0)}" r="4" fill="#fff" stroke="#000" stroke-width="1.5"/>')
o.append(f'<text x="{tx(-RW)}" y="{ty(ZF_LUG[0]) + 16}">X0 Y0 = datum corner (front-left). Orange: fence pieces ({RH:g} mm tall); green: cam pushers; '
         f'blue: toe clamps.</text>')
o.append(f'<text x="{tx(-RW)}" y="{ty(ZF_LUG[0]) + 30}">White ring: the zero seat in the corner lug, X{ZF_AT:g} Y{ZF_AT:g} (cone D{ZF_TOP:g}, bore D{ZF_HOLE:g}).</text>')
o.append(f'<text x="{tx(-RW)}" y="{ty(ZF_LUG[0]) + 44}">Grey: pockets of all 11 sheets; dark: blank {BLANK_X} x {BLANK_Y}. Scale {SC} px/mm.</text>')

# ---- preview_*.stl: fence, blank and clamps in place on a 1/4 in blank (renders, not printing) --
groups = {'fence': list(pieces.values()), 'blank': [box(0, 0, 0, BLANK_X, BLANK_Y, SHEETS['quarter'])], 'clamps': [], 'cams': []}
for rail, s in CAMS:
    c = cam.copy()
    ux, uy = rail_dir(rail)
    c.rotate(V(0, 0, 0), V(0, 0, 1), math.degrees(math.atan2(uy, ux)))
    x, y = rail_point(rail, s, CAM_D)
    groups['cams'].append(c.translate(V(x, y, 0)))
for rail, s in CLAMPS:
    c = clamp_parts['quarter'][0].copy()
    ux, uy = rail_dir(rail)
    c.rotate(V(0, 0, 0), V(0, 0, 1), math.degrees(math.atan2(uy, ux)))
    x, y = rail_point(rail, s, CLAMP_SET)
    groups['clamps'].append(c.translate(V(x, y, RH)))
for g, shapes in groups.items():
    for i, sh in enumerate(shapes):
        Mesh.Mesh(sh.tessellate(0.02)).write(str(OUT / f'preview_{g}_{i:02d}.stl'))

o.append('</svg>')
(OUT / 'plan.svg').write_text('\n'.join(o))

# ---- view export: the web app's meshes, each in its local frame (not for printing) -------------
VIEW = OUT / 'rig' if len(sys.argv) > 1 else HERE.parent / 'web' / 'rig'
VIEW_TOL, VIEW_ANGLE = 0.1, 0.5     # mm, radians: coarse, the page only draws these
VIEW.mkdir(parents=True, exist_ok=True)
def export_view(shapes, name):
    m, closed = Mesh.Mesh(), True
    for sh in shapes:               # not tessellate(): that keeps the print export's fine triangulation
        part = MeshPart.meshFromShape(Shape=sh.copy(), LinearDeflection=VIEW_TOL, AngularDeflection=VIEW_ANGLE)
        closed = closed and part.isSolid() and not part.hasNonManifolds()   # per piece: fence joints touch
        m.addMesh(part)
    p = VIEW / f'{name}.stl'
    m.write(str(p))
    m2 = Mesh.Mesh(str(p))
    vol = sum(sh.Volume for sh in shapes)
    check(closed and m2.CountFacets == m.CountFacets > 0 and abs(m2.Volume - vol) / vol < 0.02,
          f'rig/{p.name}: {len(shapes)} closed view mesh(es), {m2.CountFacets} facets, volume {m2.Volume:.0f} (solid {vol:.0f})')

export_view(list(pieces.values()), 'fence')                       # work coordinates
for key, (s, bolt) in clamp_parts.items():
    export_view([s], f'clamp_{key}')                              # bolt axis at x=y=0, z=0 rail top, +x to the toe
export_view([cam], 'cam')                                         # pivot at x=y=0, z=0 spoilboard, lever to -x
# which builder made these: rig.test.mjs compares it with fixture.json's, so stale meshes do not pass
(VIEW / 'builder.sha256').write_text(hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest() + '\n')
print(f'wrote {len([q for q in OUT.glob("*.stl") if not q.name.startswith("preview_")])} print STLs, the preview_*.stl and plan.svg to {OUT}')
print('RESULT ' + ('ok' if not fails else f'FAIL ({len(fails)}): ' + '; '.join(fails)))
sys.exit(1 if fails else 0)
