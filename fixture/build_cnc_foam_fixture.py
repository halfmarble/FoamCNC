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
hole, 3.4 hole for a 3.175 bit), and the 0.6 mm clamp squeeze. Clamps alone did not hold the
foam in the one cut run so far (docs/safety.md); the slugs need CAM tabs (docs/fixture.md).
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
                                    # along the rail clears the blank (a shoe's sleeve overhangs it by 0.35, 11.0 up)
TOE = 11.0                          # toe reach past the rail's inner face
CLAMP_W, BAR_T = 14.0, 6.0
HEEL_L = 4.0                        # heel length, at the clamp's back end
BACK = 7.0                          # bar runs this far behind the bolt axis: RW - CLAMP_SET, heel on the rail
SQUEEZE = 0.6                       # foam compressed under the toe when the clamp is tight
NOSE_MIN = 1.0
SHEETS = {'quarter': 6.35, 'half': 12.70}
# slip-on shoe: slides over a half clamp's toe and puts a pad under its nose, so the half clamp holds a 1/4 in sheet
SHOE_PAD = SHEETS['half'] - SHEETS['quarter']   # 6.35: how far the pad lowers the half clamp's nose
SHOE_CLR = 0.25                     # side and top clearance over the toe; the floor and end wall touch it
SHOE_WALL, SHOE_TOP = 1.1, 1.1      # side walls and floor; the wall over the bar top
SHOE_CAP = 1.6                      # end wall past the toe, which seats against it
SHOE_X0 = 6.0                       # the sleeve's open end, from the bolt axis toward the toe: clear of the bolt head
SHOE_RIB = 0.28                     # crush rib on each inner side wall: a light press fit, meant to pull off by hand
SHOE_RIB_LEAD = 2.0                 # the rib's ramp from nothing to full height, at the open end
# tip-bolt clamp, one kind for both sheets in place of the clamps above: its heel stands on the spoilboard
# outside the fence and is lower than its tip, so the bar leans back by TIP_LEAN; the fence bolt goes through a slot, and a grip bolt through a nut in its tip presses the sheet: with a
# loose pad on a 1/2 in sheet, with a ball (an M5 nut pressed in its top) on a 1/4 in one. To free the blank it is taken off.
TIP_LEN = {'front': 100.0, 'back': 100.0, 'left': 40.0, 'right': 40.0}   # by rail: the side ones stay clear of the gantry's wheels
TIP_TOE = 12.0                      # the tip's least reach past the rail's inner face; the planner slides it further in, sheet by sheet
TIP_BAR_Z = 15.1                    # the bar's underside above the spoilboard, at the grip bolt
TIP_HEEL_H = 10.0                   # the heel's height under the bar, at the clamp's back face
PRESS_AF, PRESS_RIBS = 8.2, 7.7     # press-in pocket for an M5 nut in the tip and the ball: between flats, and between its opposite ribs
PRESS_RIB_R, PRESS_CLEAR, PRESS_TAPER, PRESS_MOUTH = 1.0, 0.4, 0.7, 0.2   # rib radius; rib-free depth at the opening; the rib's ramp; mouth chamfer
TIP_HEEL, TIP_WALL, TIP_WEB, TIP_HEEL_WALL = 8.0, 1.55, 3.05, 3.0   # heel length; solid ahead of the nut trap, between trap and slot, slot to heel
TIP_GRIP_AT = round(TIP_WALL + PRESS_AF / 2, 3)   # the grip bolt's axis behind the tip
# the bar's lean, degrees, by rail: the heel's back edge on the spoilboard, the bar at TIP_BAR_Z over it at the grip bolt
TIP_LEAN = {rail: round(math.degrees(math.asin(TIP_BAR_Z / math.hypot(L - TIP_GRIP_AT, TIP_HEEL_H)) - math.atan2(TIP_HEEL_H, L - TIP_GRIP_AT)), 3) for rail, L in TIP_LEN.items()}
TIP_FENCE_BOLT, TIP_GRIP_BOLTS = 18, [18, 10]    # M5 lengths; the grip bolts for a 1/4 and a 1/2 in sheet
M5_NUT_H = 4.0                      # DIN 934; seated against the roof of its trap
PAD_D, PAD_H, PAD_HOLE, PAD_FLOOR = 10.0, 2.5, 5.3, 1.5
BALL_D, BALL_HIGH, BALL_LOW = 13.0, 2.9, 5.2     # diameter; its flat top above the centre; the flat face on the foam below it (7.8 mm across: a wider one brings the ball too near the rail)
BALL_H = BALL_LOW + BALL_HIGH
BALL_HOLE, BALL_GRIP = 5.5, 4.6     # the bolt's hole through it; the bore between its three ribs, which grip the thread so that ball and bolt turn together
BALL_RIB_R, BALL_RIB_LEAD = 1.0, 0.8    # rib radius; the rib's ramp at the nut's end
BALL_PROUD = 1.6                    # how far the bolt's tip stands out of the flat face, into the foam: its head is then as high as planned
TIP_GRIP_END = [SHEETS['quarter'] - SQUEEZE - BALL_PROUD, SHEETS['half'] - SQUEEZE + PAD_FLOOR]   # the grip bolt's end above the spoilboard
TIP_GRIP_SEAT = [round(TIP_GRIP_END[0] + TIP_GRIP_BOLTS[0], 3), round(TIP_GRIP_END[1] + TIP_GRIP_BOLTS[1], 3)]   # its head's underside
TIP_GRIP_TOP = [27.7, 29.5]           # its head's highest edge, by sheet, on the 40 mm clamp: the bolt leans with the bar
TIP_SWING = 3.55                    # the foot's widest level under the bar that the engraved scale takes; the ball's is 0.6 lower, 0.1 mm of reach at most (checked)
TIP_PAST = [round(BALL_D / 2 - TIP_GRIP_AT, 3), 0.0]   # the ball reaches this far past the tip; the pad does not
# the scale engraved in a tip-bolt clamp's top, along the whole slot, past the reaches it can be set to: a tick every 2 mm on one side, a long one at 12
# and every 10 mm with its number across from it (no tick there: it would read as a 1). The number is the tip's reach past the rail's inner face, read at the tip-side edge of the fence bolt's head
MARK_HEAD_D = 8.5                   # the M5 socket head's diameter, no washer under it
MARK_W, MARK_D = 0.7, 0.4           # groove width and depth: shallow, the bar is bent hardest beside the bolt
MARK_LEN, MARK_LEN_10 = 1.8, 3.0    # tick lengths, from the bar's edge inward; the slot's side is left whole
DIGIT_W, DIGIT_H, DIGIT_GAP, DIGIT_LINE = 2.2, 3.0, 0.8, 0.6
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

# ---- slip-on shoe: a half clamp holding a 1/4 in sheet --------------------------------------------
def clamp_shoe():
    """In the half clamp's local frame (as clamp()). Returns the shoe and its body without the crush ribs."""
    hb = SHEETS['half'] - SQUEEZE - RH                       # half clamp nose bottom: the shoe's floor top
    qb = hb - SHOE_PAD                                       # a quarter clamp's nose bottom: the pad's bottom
    top = max(0.0, hb + NOSE_MIN) + BAR_T                    # half clamp bar top
    w, x1 = CLAMP_W / 2 + SHOE_CLR, CLAMP_SET + TOE          # cavity half-width; the toe face
    body = box(SHOE_X0, -w - SHOE_WALL, hb - SHOE_WALL, x1 + SHOE_CAP, w + SHOE_WALL, top + SHOE_CLR + SHOE_TOP)
    body = body.cut(box(SHOE_X0 - 1, -w, hb, x1, w, top + SHOE_CLR))
    body = body.fuse(box(CLAMP_SET + 1.0, -CLAMP_W / 2, qb, x1 + SHOE_CAP, CLAMP_W / 2, hb)).removeSplitter()
    zc, rx0 = hb + NOSE_MIN + BAR_T / 2, CLAMP_SET + 1.0     # ribs at the bar's mid-height, from the pad's back edge
    s = body
    for sy in (1, -1):
        pts = [(-w * sy, zc - 0.5), (-(w - SHOE_RIB) * sy, zc), (-w * sy, zc + 0.5)]
        tri = Part.makePolygon([V(rx0, y, z) for y, z in pts] + [V(rx0, pts[0][0], pts[0][1])])
        rib = Part.Face(tri).extrude(V(x1 - rx0, 0, 0))
        # lead-in: the rib rises from nothing at its open-end start to full height over SHOE_RIB_LEAD
        lead = [(rx0, -w * sy), (rx0 + SHOE_RIB_LEAD, -(w - SHOE_RIB) * sy), (x1, -(w - SHOE_RIB) * sy), (x1, -w * sy)]
        s = s.fuse(rib.common(prism(lead, zc - 1, zc + 1)))
    return s.removeSplitter(), body, qb, top + SHOE_CLR + SHOE_TOP

shoe, shoe_body, shoe_bot, shoe_top = clamp_shoe()
half = clamp_parts['half'][0]
check(shoe.isValid() and len(shoe.Solids) == 1, f'clamp_shoe: one valid solid, volume {shoe.Volume:.0f} mm3')
check(abs(shoe.BoundBox.ZMin - shoe_bot) < 1e-6 and abs(shoe_bot - (SHEETS['quarter'] - SQUEEZE - RH)) < 1e-9,
      f'clamp_shoe: pad bottom {shoe_bot:+.2f} above rail top, where a quarter clamp\'s nose sits (foam squeezed {SQUEEZE} mm)')
check(shoe_body.common(half).Volume < 1e-3, f'clamp_shoe: the body without its ribs does not overlap the half clamp '
      f'(common {shoe_body.common(half).Volume:.4f} mm3)')
slide = [[shoe_body.common(half.copy().translate(V(0, dy * d, dz * d))).Volume for dy, dz in ((1, 0), (-1, 0), (0, 1))]
         for d in (SHOE_CLR - 0.01, SHOE_CLR + 0.01)]        # the half clamp moved to each side and up, by just under and over the gap
check(max(slide[0]) < 1e-3 and min(slide[1]) > 1e-3, f'clamp_shoe: the gap to the half clamp is {SHOE_CLR:.2f} mm on each side and over the bar')
# each rib's bite into the half clamp: the triangle's tip past the side face, (RIB-CLR)^2/RIB wide x (RIB-CLR) deep / 2,
# along the full-height length (low end) up to the whole rib with its ramp (high end)
tip = (SHOE_RIB - SHOE_CLR) ** 2 / SHOE_RIB * 1.0 / 2
lo_b, hi_b = tip * (TOE - 1.0 - SHOE_RIB_LEAD), tip * (TOE - 1.0)
bites = [shoe.common(half).common(box(-20, y0, -20, 40, y1, 30)).Volume for y0, y1 in ((-20, 0), (0, 20))]
check(all(lo_b - 1e-3 <= b <= hi_b + 1e-3 for b in bites), f'clamp_shoe: each crush rib presses on its side of the half clamp, '
      f'{SHOE_RIB - SHOE_CLR:.2f} mm deep ({bites[0]:.3f} / {bites[1]:.3f} mm3, expected {lo_b:.3f}..{hi_b:.3f})')
check(shoe.common(half.copy().translate(V(0.01, 0, 0))).Volume > shoe.common(half).Volume + 1e-3 and
      shoe.common(half.copy().translate(V(0, 0, -0.01))).Volume > shoe.common(half).Volume + 1e-3,
      'clamp_shoe: the toe seats on its end wall and the nose on its floor')
M5_HEAD_D, M5_WASHER_D = 8.5, 10.0                           # ISO 4762 socket head (the app's BOLT_HEAD_D); ISO 7089 washer
gap = shoe.BoundBox.XMin - max(M5_HEAD_D, M5_WASHER_D) / 2
check(gap >= 1.0 - 1e-9, f'clamp_shoe: sleeve end {gap:.2f} mm clear of the bolt head or a washer under it')
low = shoe.common(box(-BACK - 1, -20, -20, CLAMP_SET + 1.0 - 1e-6, 20, 1.0)).Volume
check(low < 1e-6, f'clamp_shoe: over the rail and 1 mm in front of its face nothing comes within 1 mm of the rail top '
      f'(floor bottom {SHEETS["half"] - SQUEEZE - RH - SHOE_WALL:+.2f}; common {low:.4f} mm3)')

# ---- tip-bolt clamps ------------------------------------------------------------------------------
def hexagon(af, z, turn):
    return Part.makePolygon([V(af / math.sqrt(3) * math.cos(math.radians(60 * k + turn)), af / math.sqrt(3) * math.sin(math.radians(60 * k + turn)), z)
                             for k in range(7)])
def press_pocket(turn=0, over=1.0, ribs=True):
    """What to cut for a press-in M5 nut: floor at z=0, opening at z=NUT_TRAP_H and `over` past it, a rib on each flat.
    ribs=False: the bare hexagon, for the view meshes (hundreds of facets nobody sees)."""
    h, af = NUT_TRAP_H, PRESS_AF + 2 * PRESS_MOUTH
    c = Part.Face(hexagon(PRESS_AF, 0, turn)).extrude(V(0, 0, h + over))
    if not ribs: return c
    d, z = PRESS_RIBS / 2 + PRESS_RIB_R, h - PRESS_CLEAR - PRESS_TAPER
    for k in range(6):
        a = math.radians(60 * k + 30 + turn)
        x, y = d * math.cos(a), d * math.sin(a)
        c = c.cut(Part.makeCylinder(PRESS_RIB_R, z + 1, V(x, y, -1)).fuse(Part.makeCone(PRESS_RIB_R, d - PRESS_AF / 2 - 0.02, PRESS_TAPER, V(x, y, z))))
    c = c.fuse(Part.makeLoft([hexagon(PRESS_AF, h - PRESS_MOUTH, turn), hexagon(af, h, turn)], True, True))
    return c.fuse(Part.Face(hexagon(af, h, turn)).extrude(V(0, 0, over))).removeSplitter()
def tip_lean(L):
    return next(TIP_LEAN[k] for k in TIP_LEN if TIP_LEN[k] == L)
def lean(shape, L, back=False):
    """A clamp part from tip_clamp()'s frame, leaned about the grip bolt's axis at the bar's underside, tip up (back: undone)."""
    return shape.copy().rotate(V(-TIP_GRIP_AT, 0, TIP_BAR_Z), V(0, -1, 0), -tip_lean(L) if back else tip_lean(L))
def tip_back(L):
    """How far the leaned clamp stands back so that its foot, which leans with it, reaches as far as a level one's."""
    return TIP_SWING * math.sin(math.radians(tip_lean(L)))
def mark_x(reach, L):
    """Where the fence bolt head's tip-side edge stands on the clamp's top, in tip_clamp()'s frame, with the tip `reach` past the rail."""
    a, off = math.radians(tip_lean(L)), reach - TIP_GRIP_AT + CLAMP_SET - MARK_HEAD_D / 2 - tip_back(L)
    return -TIP_GRIP_AT - (off - BAR_T * math.sin(a)) / math.cos(a)
def digit(ch, x, y, z0, z1):
    """A seven-segment digit, its lower left corner at x, y, read with +x to the right."""
    w, h, t, m = DIGIT_W, DIGIT_H, DIGIT_LINE, (DIGIT_H - DIGIT_LINE) / 2
    seg = {'a': (0, h - t, w, h), 'b': (w - t, m, w, h), 'c': (w - t, 0, w, m + t), 'd': (0, 0, w, t), 'e': (0, 0, t, m + t), 'f': (0, m, t, h), 'g': (0, m, w, m + t)}
    on = {'0': 'abcdef', '1': 'bc', '2': 'abged', '3': 'abgcd', '4': 'fgbc', '5': 'afgcd', '6': 'afgedc', '7': 'abc', '8': 'abcdefg', '9': 'abcdfg'}[ch]
    return [box(x + seg[k][0], y + seg[k][1], z0, x + seg[k][2], y + seg[k][3], z1) for k in on]
def tip_marks(L):
    """The scale's grooves for a clamp L long, as (solids, reaches with a tick, reaches with a number, the most it can be set to)."""
    top, w = TIP_BAR_Z + BAR_T, CLAMP_W / 2
    most = int(min(L - TIP_HEEL - TIP_HEEL_WALL - BOLT_HOLE / 2 - CLAMP_SET, L - TIP_HEEL - RW - 0.5))      # slot's end; heel outside the fence
    z0, z1, out = top - MARK_D, top + 1, []
    near, far_end = -(TIP_WALL + PRESS_AF + TIP_WEB), -(L - TIP_HEEL - TIP_HEEL_WALL)      # the slot's two ends
    ticks = [n for n in range(0, int(L), 2) if far_end <= mark_x(n, L) <= near]
    tens = [int(TIP_TOE)] + list(range(20, ticks[-1] + 1, 10))
    for n in ticks:
        x, far = mark_x(n, L), MARK_LEN_10 if n in tens else MARK_LEN
        out.append(box(x - MARK_W / 2, w - far, z0, x + MARK_W / 2, w + 1, z1))
    for n in tens:
        x = mark_x(n, L) - DIGIT_W - DIGIT_GAP / 2 - (DIGIT_W - DIGIT_LINE) / 2 * (n < 20)       # a 1 fills only its cell's right side
        for i, ch in enumerate(str(n)): out += digit(ch, x + i * (DIGIT_W + DIGIT_GAP), -w + 0.6, z0, z1)
    return out, ticks, tens, most
def tip_clamp(L, ribs=True, marks=True):
    """Tip at x=0, bar level to x=-L with its underside at TIP_BAR_Z; lean() stands it on its heel, z=0 the spoilboard."""
    w, r, top = CLAMP_W / 2, BOLT_HOLE / 2, TIP_BAR_Z + BAR_T
    # the heel: its foot and its face to the fence are flat and upright once the bar leans
    corner = lean(Part.Vertex(V(-L + TIP_HEEL, 0, TIP_BAR_Z)), L).Point
    heel = box(-L, -w, -5, -L + 2 * TIP_HEEL, w, TIP_BAR_Z).common(lean(box(-2 * L, -w, 0, corner.x, w, 40), L, back=True))
    s = box(-L, -w, TIP_BAR_Z, 0, w, top).fuse(heel)
    a, b = -(L - TIP_HEEL - TIP_HEEL_WALL - r), -round(TIP_WALL + PRESS_AF + TIP_WEB + r, 3)      # the fence bolt centre's limits
    check(a <= -(CLAMP_SET + TIP_TOE) <= b, f'tip-bolt clamp {L:g}: the fence bolt is inside the slot, {-b:g} to {-a:g} from the tip')
    s = s.cut(box(a, -r, -1, b, r, 40))
    for x in (a, b, -TIP_GRIP_AT): s = s.cut(Part.makeCylinder(r, 41, V(x, 0, -1)))
    c = press_pocket(30, ribs=ribs).rotate(V(0, 0, 0), V(1, 0, 0), 180).translate(V(-TIP_GRIP_AT, 0, TIP_BAR_Z + NUT_TRAP_H))   # flats across the bar's length
    s = s.cut(c)
    if marks: s = s.cut(Part.makeCompound(tip_marks(L)[0]))
    return s.removeSplitter()
tip_pad = Part.makeCylinder(PAD_D / 2, PAD_H).cut(Part.makeCylinder(PAD_HOLE / 2, PAD_H, V(0, 0, PAD_FLOOR)))
def tip_foot(ribs=True):
    ball = Part.makeSphere(BALL_D / 2, V(0, 0, BALL_LOW)).common(box(-10, -10, 0, 10, 10, BALL_H))
    floor = BALL_H - NUT_TRAP_H
    hole = Part.makeCylinder(BALL_HOLE / 2, floor + 0.5, V(0, 0, 0))
    d = BALL_GRIP / 2 + BALL_RIB_R
    for k in range(3 if ribs else 0):
        x, y = d * math.cos(math.radians(120 * k + 90)), d * math.sin(math.radians(120 * k + 90))
        z = floor - BALL_RIB_LEAD
        hole = hole.cut(Part.makeCylinder(BALL_RIB_R, z, V(x, y, 0)).fuse(Part.makeCone(BALL_RIB_R, d - BALL_HOLE / 2, BALL_RIB_LEAD, V(x, y, z))))
    return ball.cut(press_pocket(ribs=ribs).translate(V(0, 0, floor))).cut(hole)
tip_ball, ball_view = tip_foot(), tip_foot(ribs=False)
for name, q in (('pad', tip_pad), ('ball', tip_ball)): check(q.isValid() and len(q.Solids) == 1, f'tip-bolt {name}: one valid solid')
flat = [f for f in tip_ball.Faces if f.BoundBox.ZMax < 1e-6]
bore = tip_ball.distToShape(Part.makeLine(V(0, 0, 0.1), V(0, 0, 1)))[0]
flat_area = sum(f.Area for f in flat)
check(len(flat) == 1 and abs(tip_ball.BoundBox.ZMin) < 1e-6 and flat_area > 20 and abs(bore - BALL_GRIP / 2) < 1e-3
      and tip_ball.common(Part.makeCylinder(BALL_GRIP / 2 - 0.01, 20, V(0, 0, -5))).Volume < 1e-6
      and ball_view.common(Part.makeCylinder(2.5, 20, V(0, 0, -5))).Volume < 1e-6,
      f'tip-bolt ball: flat face {flat_area:.1f} mm2, {2 * math.sqrt((BALL_D / 2) ** 2 - BALL_LOW ** 2):.2f} mm across; open right through, {2 * bore:.2f} mm between the ribs')
check(TIP_GRIP_END[0] > 1.0, f'tip-bolt ball: the grip bolt tip stands {TIP_GRIP_END[0]:.2f} mm over the spoilboard')
off = abs(TIP_BAR_Z - (SHEETS['quarter'] - SQUEEZE + BALL_LOW) - TIP_SWING) * math.sin(math.radians(max(TIP_LEAN.values())))
check(off <= 0.1, f'tip-bolt ball: it reaches within {off:.3f} mm of what the engraved scale takes')
tipbolt, tip_view = {}, {}
fence_solid = Part.makeCompound(list(pieces.values()))
for rail, L in TIP_LEN.items():
    if L not in tipbolt: tipbolt[L] = tip_clamp(L)
    check(tipbolt[L].isValid() and len(tipbolt[L].Solids) == 1, f'tip-bolt clamp {L:g} ({rail}): one valid solid')
    cut, ticks, tens, most = tip_marks(L)
    bare = tip_clamp(L, marks=False)
    gone, asked = bare.Volume - tipbolt[L].Volume, sum(q.common(bare).Volume for q in cut)
    slot = [q for q in cut if q.BoundBox.YMin < BOLT_HOLE / 2 and q.BoundBox.YMax > -BOLT_HOLE / 2]
    check(0 < gone <= asked + 1e-3 and not slot and tipbolt[L].BoundBox.DiagonalLength == bare.BoundBox.DiagonalLength,
          f'tip-bolt clamp {L:g} ({rail}): scale {ticks[0]} to {ticks[-1]} mm, numbers {tens}, {gone:.1f} mm3 cut, clear of the slot')
    x, y = rail_point(rail, [s_ for r_, s_ in CLAMPS if r_ == rail][0], CLAMP_SET)
    turn = math.degrees(math.atan2(rail_dir(rail)[1], rail_dir(rail)[0]))
    tilt = math.radians(TIP_LEAN[rail])
    ends = []                                                            # the fence bolt's end above the spoilboard, up to 40 mm of reach
    for n in (int(TIP_TOE), min(40, most), most):                  # 40 mm: the planner's own limit
        back = n + CLAMP_SET - TIP_GRIP_AT - tip_back(L)                 # from the grip bolt back to the fence bolt
        head = TIP_BAR_Z + BAR_T / math.cos(tilt) - (back - MARK_HEAD_D / 2) * math.tan(tilt)      # the head bears on the bar's higher side
        if n <= 40: ends.append(head - TIP_FENCE_BOLT)
        low = lean(tipbolt[L], L).translate(V(CLAMP_SET + n - tip_back(L), 0, -RH)).rotate(V(0, 0, 0), V(0, 0, 1), turn).translate(V(x, y, RH))
        shaft = Part.makeCylinder(2.5, 40, V(x, y, 0))
        hit, touch = low.common(fence_solid).Volume, low.common(shaft).Volume
        gap = low.distToShape(fence_solid)[0]
        check(hit < 1e-3 and touch < 1e-3 and gap > 0.2 and abs(low.BoundBox.ZMin) < 1e-3,
              f'tip-bolt clamp {L:g} ({rail}): leaned {TIP_LEAN[rail]:g} degrees at {n} mm, heel on the spoilboard (z {low.BoundBox.ZMin:.3f}), {hit:.4f} mm3 into the fence, {gap:.2f} mm from it, {touch:.4f} mm3 into the fence bolt')
    engaged = [NUT_TRAP_H - max(end, NUT_TRAP_H - M5_NUT_H) for end in ends]
    check(min(ends) >= 0 and min(engaged) >= 1.6, f'tip-bolt clamp {L:g} ({rail}): fence bolt M5x{TIP_FENCE_BOLT} tip z {min(ends):.1f} to {max(ends):.1f}, {min(engaged):.1f} to {max(engaged):.1f} mm in the nut')
    for i, key in enumerate(('quarter', 'half')):
        foot, foot_z = (ball_view, SHEETS[key] - SQUEEZE) if key == 'quarter' else (tip_pad, SHEETS[key] - SQUEEZE)
        gx = CLAMP_SET + TIP_TOE - TIP_GRIP_AT                            # clamp()'s frame: bolt axis at x=y=0, z=0 rail top
        q = [lean(tip_clamp(L, ribs=False, marks=False), L).translate(V(CLAMP_SET + TIP_TOE, 0, -RH)), foot.copy().translate(V(gx, 0, foot_z - RH)),
             Part.makeCylinder(2.5, TIP_GRIP_BOLTS[i], V(gx, 0, TIP_GRIP_END[i] - RH))]
        tip_view[f'clamp_tipbolt_{L:g}_{key}'] = q
        low = [p.copy().rotate(V(0, 0, 0), V(0, 0, 1), turn).translate(V(x, y, RH)) for p in q]
        hit = sum(p.common(fence_solid).Volume for p in low)
        gap = min(p.distToShape(fence_solid)[0] for p in low[1:])
        nut = TIP_BAR_Z + NUT_TRAP_H
        # the bolt leans with its nut: about the ball's flat, or lifted off the pad's floor by its own end's rim
        top = max(lean(Part.makeCylinder(MARK_HEAD_D / 2, 5.0, V(-TIP_GRIP_AT, 0, TIP_GRIP_SEAT[i])), L).BoundBox.ZMax, 0) + (2.5 * math.sin(tilt) if i else 0)
        check(top <= TIP_GRIP_TOP[i], f'tip-bolt clamp {L:g} ({rail}, {SHEETS[key]} mm sheet): leaned grip bolt head top z {top:.2f}, taken as {TIP_GRIP_TOP[i]:g}')
        held = min(TIP_GRIP_SEAT[i], nut) - max(TIP_GRIP_END[i], nut - M5_NUT_H)
        check(hit < 1e-3 and gap >= 1.5 and abs(low[0].BoundBox.ZMin) < 1e-3 and held >= M5_NUT_H - 1e-9
              and TIP_GRIP_SEAT[i] >= TIP_BAR_Z + BAR_T + 1.0 and low[0].BoundBox.ZMax < TIP_GRIP_SEAT[i] and low[1].BoundBox.ZMax < TIP_BAR_Z,
              f'tip-bolt clamp {L:g} ({rail}, {SHEETS[key]} mm sheet): heel on the spoilboard, {hit:.4f} mm3 into the fence, '
              f'{"ball" if key == "quarter" else "pad"} {gap:.2f} mm from it; grip bolt M5x{TIP_GRIP_BOLTS[i]} {held:.1f} mm in the nut, '
              f'{TIP_GRIP_SEAT[i] - TIP_BAR_Z - BAR_T:.2f} mm left to turn, head top z {TIP_GRIP_SEAT[i] + 5.0:.2f}')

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

def footprint(rail, s, shoe=False, reach=None):
    w = CLAMP_W / 2 + (SHOE_CLR + SHOE_WALL if shoe else 0.0)
    t = reach if reach is not None else TOE + (SHOE_CAP if shoe else 0.0)
    return {'front': (s - w, 0, s + w, t), 'back': (s - w, PY - t, s + w, PY),
            'left': (0, s - w, t, s + w), 'right': (PX - t, s - w, PX, s + w)}[rail]

dxfs = sorted(DXF_DIR.glob('layer-*.dxf'))
check(len(dxfs) == 11, f'{len(dxfs)} sheet DXFs read from {DXF_DIR.relative_to(HERE.parent)}')
worst, worst_shoe, worst_tip = {}, {}, (1e9, '', 0.0, '')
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
        r = footprint(rail, s, reach=TIP_TOE + max(TIP_PAST))       # the tip-bolt clamps' furthest reach, on every sheet
        d = min((seg_rect_dist(pl[i], pl[(i + 1) % len(pl)], r) for pl in polys[1:] for i in range(len(pl))), default=1e9)
        worst_tip = min(worst_tip, (d, rail, s, f.name))
        if f'-{SHEETS["quarter"]:.2f}mm' in f.name:                   # shoes are worn on the 1/4 in sheets only
            r = footprint(rail, s, shoe=True)
            d = min((seg_rect_dist(pl[i], pl[(i + 1) % len(pl)], r) for pl in polys[1:] for i in range(len(pl))), default=1e9)
            if d < worst_shoe.get(k, (1e9, ''))[0]: worst_shoe[k] = (d, f.name)
for (rail, s), (d, fn) in worst.items():
    check(d >= CLEAR_MIN, f'clamp {rail} {s:.1f}: toe footprint {d:.2f} mm from the nearest pocket ({fn})')
n_quarter = sum(f'-{SHEETS["quarter"]:.2f}mm' in f.name for f in dxfs)
check(len(worst_shoe) == len(CLAMPS) and n_quarter == 5, f'shoe footprints measured at all {len(worst_shoe)} stations on '
      f'the {n_quarter} 1/4 in sheets (E, G, I, J, K)')
d, (rail, s), fn = min((v[0], k, v[1]) for k, v in worst_shoe.items())
check(d >= CLEAR_MIN, f'half clamps with shoes on the 1/4 in sheets: every toe footprint at least {CLEAR_MIN} mm from every '
      f'pocket (least {d:.2f}: {rail} {s:.1f}, {fn})')

check(worst_tip[0] >= CLEAR_MIN, f'tip-bolt clamps: every tip footprint at least {CLEAR_MIN} mm from every pocket of every sheet '
      f'(least {worst_tip[0]:.2f}: {worst_tip[1]} {worst_tip[2]:.1f}, {worst_tip[3]})')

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
def clamp_rect(rail, s, shoe=False):
    """Footprint of a clamp bar tightened square to its rail (with a shoe: grown by the shoe's walls)."""
    cx, cy = rail_point(rail, s, CLAMP_SET)
    ux, uy = rail_dir(rail)
    w, hi = CLAMP_W / 2 + (SHOE_CLR + SHOE_WALL if shoe else 0.0), CLAMP_SET + TOE + (SHOE_CAP if shoe else 0.0)
    a, b = (cx - ux * BACK, cy - uy * BACK), (cx + ux * hi, cy + uy * hi)
    if ux: return (min(a[0], b[0]), cy - w, max(a[0], b[0]), cy + w)
    return (cx - w, min(a[1], b[1]), cx + w, max(a[1], b[1]))
def pt_rect(p, r):
    return math.hypot(max(r[0] - p[0], 0, p[0] - r[2]), max(r[1] - p[1], 0, p[1] - r[3]))
sweep = min((pt_rect(rail_point(rc, sc, CAM_D), clamp_rect(rk, sk)) - (CAM_LEVER + 3.0), rc, sc, rk, sk)
            for rc, sc in CAMS for rk, sk in CLAMPS)
check(sweep[0] >= 2.0, f'cam levers clear every clamp bar (clamps square to the rail) by at least 2.0 mm '
      f'(least {sweep[0]:.2f}: cam {sweep[1]} {sweep[2]} to clamp {sweep[3]} {sweep[4]})')
sweep = min((pt_rect(rail_point(rc, sc, CAM_D), clamp_rect(rk, sk, shoe=True)) - (CAM_LEVER + 3.0), rc, sc, rk, sk)
            for rc, sc in CAMS for rk, sk in CLAMPS)
check(sweep[0] >= 2.0, f'cam levers clear every half clamp with a shoe (square to the rail) by at least 2.0 mm '
      f'(least {sweep[0]:.2f}: cam {sweep[1]} {sweep[2]} to clamp {sweep[3]} {sweep[4]})')

tip_gap = min((abs(sc - sk) - CLAMP_W / 2 - (CAM_LEVER + 3.0), rc, sc, sk) for rc, sc in CAMS for rk, sk in CLAMPS if rk == rc)
check(tip_gap[0] >= 2.0, f'cam levers clear every tip-bolt clamp by at least 2.0 mm (least {tip_gap[0]:.2f}: '
      f'cam {tip_gap[1]} {tip_gap[2]} to clamp {tip_gap[3]})')

# ---- export in print pose, then check each mesh --------------------------------------------
OUT.mkdir(parents=True, exist_ok=True)
def export(shape, name, tol=0.02):
    bb = shape.BoundBox
    s = shape.copy().translate(V(-bb.XMin, -bb.YMin, -bb.ZMin))
    m = Mesh.Mesh(s.tessellate(tol))
    p = OUT / f'{name}.stl'
    m.write(str(p))
    m2 = Mesh.Mesh(str(p))
    check(m2.isSolid() and not m2.hasNonManifolds() and not m2.hasSelfIntersections() and m2.CountFacets > 0
          and abs(m2.Volume - shape.Volume) / shape.Volume < 0.002,
          f'{p.name}: closed mesh, {m2.CountFacets} facets, volume {m2.Volume:.0f} (solid {shape.Volume:.0f})')

for n, p in pieces.items(): export(p, f'Fence_{n}')
for key, (s, bolt) in clamp_parts.items():
    export(s.copy().rotate(V(0, 0, 0), V(1, 0, 0), 180), f'Clamp_{key}_inch_M5x{bolt}')
for L, s in tipbolt.items(): export(s.copy().rotate(V(0, 0, 0), V(1, 0, 0), 180), f'Clamp_tipbolt_{L:g}mm')
export(tip_pad, 'Clamp_tipbolt_pad')
export(tip_ball.copy().rotate(V(0, 0, 0), V(1, 0, 0), 180), 'Clamp_tipbolt_ball', 0.01)      # prints on its flat top
export(cam.copy().rotate(V(0, 0, 0), V(1, 0, 0), 180), 'CamPusher')
export(shoe.copy().rotate(V(0, 0, 0), V(0, 1, 0), 90), 'Clamp_shoe_half_to_quarter')   # prints on its closed end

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
export_view([half.fuse(shoe_body).removeSplitter()], 'clamp_half_shoe')   # the half clamp wearing its shoe, same frame
for name, q in tip_view.items(): export_view(q, name)              # in clamp()'s frame: the clamp, its pad or ball, the grip bolt's shank
export_view([cam], 'cam')                                         # pivot at x=y=0, z=0 spoilboard, lever to -x
# which builder made these: rig.test.mjs compares it with fixture.json's, so stale meshes do not pass
(VIEW / 'builder.sha256').write_text(hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest() + '\n')
print(f'wrote {len([q for q in OUT.glob("*.stl") if not q.name.startswith("preview_")])} print STLs, the preview_*.stl and plan.svg to {OUT}')
print('RESULT ' + ('ok' if not fails else f'FAIL ({len(fails)}): ' + '; '.join(fails)))
sys.exit(1 if fails else 0)
