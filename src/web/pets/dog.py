# The dog desk pet: a cream puppy with floppy caramel ears and a red collar, modelled in Blender and
# rendered into sprite frames.
#
#   blender --background --factory-startup --python src/web/pets/dog.py -- --out <dir> [--only walk] [--frames 0,3] [--size 512]
#
# The dog faces +X and the camera looks at its right side from a little in front. Every part is a signed
# distance field: rounded shapes joined with soft seams, turned into a mesh for each frame, so the legs grow
# out of the body in any pose and there is one dog in every animation. Nothing is keyframed: a pose_*
# function places the parts for one moment of a loop. dog.ts builds the sheet (src/web/public/pet-dog.webp); Pet.tsx draws it.
import json, os, sys
from math import cos, pi, radians, sin

import bpy
import numpy as np
import openvdb
from mathutils import Matrix, Vector

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
def arg(name, default=None):
    return argv[argv.index(name) + 1] if name in argv else default

OUT = arg("--out", "/tmp/dog-frames")
ONLY = arg("--only")
FRAMES = [int(x) for x in arg("--frames").split(",")] if arg("--frames") else None
SIZE = int(arg("--size", "512"))

# ---- the sheet's contract: dog.ts reads it, and Pet.tsx must say the same ----
ANIMS = {
    "walk": {"row": 0, "frames": 12, "ms": 420},
    "lie": {"row": 1, "frames": 12, "ms": 3600},
    "sit": {"row": 2, "frames": 12, "ms": 2400},
    "bark": {"row": 3, "frames": 12, "ms": 900},
}
if "--spec" in argv:
    print("SPEC " + json.dumps(ANIMS))
    sys.exit(0)

# The panel shows a cell WIDTH_PX wide and moves the pet SPEED px/s (src/web/Pet.tsx).
WIDTH_PX, SPEED = 80, 55
ORTHO = 17.0                     # units across a cell
CAM_YAW, CAM_ELEV = radians(27), radians(9)
TARGET = Vector((0.7, 0, 7.35))
# Speed along X that looks like SPEED on the page; a planted paw travels back exactly this fast.
WALK_SPEED = SPEED / (WIDTH_PX / ORTHO) / cos(CAM_YAW)
VOXEL = 0.13

def hexcol(h):
    c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return np.array([((v + 0.055) / 1.055) ** 2.4 if v > 0.04045 else v / 12.92 for v in c])

CREAM, CARAMEL, EAR = hexcol("F6E6CE"), hexcol("D08B48"), hexcol("A9622C")
MOUTH, TONGUE = hexcol("6E2320"), hexcol("E8807C")

# ---- scene ----
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "BLENDER_EEVEE"
scene.render.film_transparent = True
scene.render.resolution_x = scene.render.resolution_y = SIZE
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGBA"
scene.view_settings.view_transform = "Standard"
scene.view_settings.look = "None"
scene.eevee.use_raytracing = True
scene.eevee.taa_render_samples = 48
world = bpy.data.worlds.new("w")
scene.world = world
world.use_nodes = True
world.node_tree.nodes["Background"].inputs[0].default_value = (1.0, 0.95, 0.91, 1)
world.node_tree.nodes["Background"].inputs[1].default_value = 0.62

cam_data = bpy.data.cameras.new("cam")
cam_data.type, cam_data.ortho_scale, cam_data.clip_end = "ORTHO", ORTHO, 1000
cam = bpy.data.objects.new("cam", cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
cam_dir = Vector((sin(CAM_YAW) * cos(CAM_ELEV), -cos(CAM_YAW) * cos(CAM_ELEV), sin(CAM_ELEV)))
cam.location = TARGET + cam_dir * 200
cam.rotation_euler = (-cam_dir).to_track_quat("-Z", "Y").to_euler()

def light(name, direction, energy, colour, shadow=True):
    data = bpy.data.lights.new(name, "SUN")
    data.energy, data.color, data.angle, data.use_shadow = energy, colour, radians(22), shadow
    ob = bpy.data.objects.new(name, data)
    scene.collection.objects.link(ob)
    ob.rotation_euler = Vector(direction).to_track_quat("Z", "Y").to_euler()
light("key", (0.3, -0.9, 1.0), 1.95, (1.0, 0.98, 0.95))
light("rim", (-0.8, 0.5, 0.6), 0.9, (1.0, 0.9, 0.8), shadow=False)

def material(name, colour=None, rough=0.6, coat=0.0, metal=0.0, glow=0.0):
    """A plain material; without a colour it reads the mesh's own `col` attribute."""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    if colour is None:
        a = m.node_tree.nodes.new("ShaderNodeAttribute")
        a.attribute_name = "col"
        m.node_tree.links.new(a.outputs["Color"], b.inputs["Base Color"])
    else:
        b.inputs["Base Color"].default_value = (*colour, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    b.inputs["Coat Weight"].default_value = coat
    b.inputs["Coat Roughness"].default_value = 0.1
    if glow:
        b.inputs["Emission Color"].default_value = (1, 1, 1, 1)
        b.inputs["Emission Strength"].default_value = glow
    return m
M_COAT = material("coat")
M_DARK = material("dark", hexcol("1E1512"), rough=0.3, coat=0.4)
M_LINE = material("line", hexcol("4A2A1A"), rough=0.8)
M_GLINT = material("glint", (1, 1, 1), glow=1.0)
M_COLLAR = material("collar", hexcol("D0342C"), rough=0.45, coat=0.2)
M_TAG = material("tag", hexcol("F7C23C"), rough=0.35, coat=0.3)

def shadow_material():
    """A soft dark patch on the ground, fading to nothing at its rim."""
    m = bpy.data.materials.new("shadow")
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    N, L = nt.nodes.new, nt.links.new
    out, mix, clear, dark = N("ShaderNodeOutputMaterial"), N("ShaderNodeMixShader"), N("ShaderNodeBsdfTransparent"), N("ShaderNodeEmission")
    dark.inputs[0].default_value = (0.05, 0.03, 0.02, 1)
    tc, length, ramp = N("ShaderNodeTexCoord"), N("ShaderNodeVectorMath"), N("ShaderNodeMapRange")
    length.operation, ramp.interpolation_type = "LENGTH", "SMOOTHSTEP"
    L(tc.outputs["Object"], length.inputs[0])
    for i, v in ((1, 1.0), (2, 0.2), (3, 0.0), (4, 0.34)):
        ramp.inputs[i].default_value = v
    L(length.outputs["Value"], ramp.inputs[0])
    L(ramp.outputs[0], mix.inputs[0])
    L(clear.outputs[0], mix.inputs[1])
    L(dark.outputs[0], mix.inputs[2])
    L(mix.outputs[0], out.inputs[0])
    m.surface_render_method = "BLENDED"
    return m
M_SHADOW = shadow_material()

# ---- distance fields: each takes points (N, 3) and returns distances (N,) ----
def ball(c, r):
    """An ellipsoid; r is one radius or three."""
    c, r = np.array(c, float), np.ones(3) * np.array(r, float)
    def f(p):
        q = p - c
        k0 = np.linalg.norm(q / r, axis=1)
        k1 = np.linalg.norm(q / (r * r), axis=1)
        return np.where(k1 > 1e-9, k0 * (k0 - 1) / np.maximum(k1, 1e-9), -r.min())
    return f

def limb(a, b, ra, rb):
    """A capsule from a to b whose radius goes from ra to rb."""
    a, b = np.array(a, float), np.array(b, float)
    def f(p):
        d = b - a
        h = np.clip((p - a) @ d / max(d @ d, 1e-9), 0, 1)
        return np.linalg.norm(p - a - h[:, None] * d, axis=1) - (ra + (rb - ra) * h)
    return f

def join(parts):
    """A union of (field, k) with a soft seam of size k."""
    def f(p):
        d = parts[0][0](p)
        for g, k in parts[1:]:
            e = g(p)
            h = np.clip(0.5 + 0.5 * (e - d) / k, 0, 1)
            d = e * (1 - h) + d * h - k * h * (1 - h)
        return d
    return f

def carve(f, g, k):
    """f with g cut out of it."""
    def out(p):
        d, e = f(p), -g(p)
        h = np.clip(0.5 - 0.5 * (e - d) / k, 0, 1)
        return e * (1 - h) + d * h + k * h * (1 - h)
    return out

def smooth(u):
    u = np.clip(u, 0, 1)
    return u * u * (3 - 2 * u)

def paint(base, *masks):
    """Vertex colours: the base, then each (field, colour) wherever its field is negative."""
    def f(p):
        col = np.tile(base, (len(p), 1))
        for g, c in masks:
            w = smooth(0.5 - g(p) / 0.2)[:, None]
            col = col * (1 - w) + c * w
        return col
    return f

frame_objects = []
def add(mesh, mat, matrix=None):
    mesh.materials.append(mat)
    ob = bpy.data.objects.new(mesh.name, mesh)
    scene.collection.objects.link(ob)
    if matrix is not None:
        ob.matrix_world = matrix
    frame_objects.append(ob)
    return ob

def mesh_of(name, field, lo, hi, colour=None, voxel=VOXEL):
    """The surface of a field inside the box lo..hi, with normals from the field itself."""
    lo, hi = np.array(lo, float), np.array(hi, float)
    n = np.ceil((hi - lo) / voxel).astype(int) + 1
    axes = [lo[i] + voxel * np.arange(n[i]) for i in range(3)]
    pts = np.stack(np.meshgrid(*axes, indexing="ij"), -1).reshape(-1, 3)
    grid = openvdb.FloatGrid(10.0)
    grid.copyFromArray(field(pts).reshape(n).astype(np.float32))
    verts, tris, quads = grid.convertToPolygons(0.0, 0.0)
    v = np.asarray(verts, float) * voxel + lo
    grad = np.stack([field(v + e) - field(v - e) for e in np.eye(3) * 0.03], -1)
    grad /= np.maximum(np.linalg.norm(grad, axis=1, keepdims=True), 1e-9)
    faces = [tuple(int(i) for i in f) for f in (*tris, *quads)]
    a, b, c = (v[[f[i] for f in faces]] for i in range(3))
    if np.sum(np.cross(b - a, c - a) * grad[[f[0] for f in faces]]) < 0:
        faces = [f[::-1] for f in faces]
    me = bpy.data.meshes.new(name)
    me.from_pydata(v.tolist(), [], faces)
    me.polygons.foreach_set("use_smooth", [True] * len(me.polygons))
    if colour is not None:
        rgba = np.concatenate([colour(v), np.ones((len(v), 1))], 1)
        me.color_attributes.new("col", "FLOAT_COLOR", "POINT").data.foreach_set("color", rgba.ravel().astype(np.float32))
    me.normals_split_custom_set_from_vertices(grad.tolist())
    return me

def tube(points, radius, mat, matrix):
    """A round line through the points."""
    cu = bpy.data.curves.new("line", "CURVE")
    cu.dimensions, cu.bevel_depth, cu.bevel_resolution, cu.use_fill_caps = "3D", radius, 4, True
    s = cu.splines.new("POLY")
    s.points.add(len(points) - 1)
    for sp, p in zip(s.points, points):
        sp.co = (*p, 1)
    return add(cu, mat, matrix)

def T(*v):
    return Matrix.Translation(Vector(v))
def R(a, axis):
    return Matrix.Rotation(a, 4, axis)
def S(*v):
    return Matrix.Diagonal((*v, 1.0))

# ---- the head, in its own space: origin at the centre of the skull ----
MUZZLE = (2.35, 0, -1.2)
def head_field(jaw):
    """The skull and muzzle; jaw 0..1 opens the mouth."""
    f = join([(ball((0, 0, 0), (3.5, 3.5, 3.3)), 0), (ball((0.9, 0, -1.3), (2.75, 3.15, 2.0)), 0.8), (ball(MUZZLE, (1.95, 1.95, 1.45)), 0.9)])
    if jaw <= 0.02:
        return f, None
    drop = 1.15 * jaw
    f = join([(f, 0), (ball((2.3, 0, -1.75 - drop), (1.75, 1.6, 1.0)), 0.6)])
    hole = ball((3.75, 0, -1.72 - 0.55 * drop), (1.6, 1.2, 0.16 + 0.62 * drop))
    return carve(f, hole, 0.18), hole

def on_head(field, az, el):
    """The point of the head's surface in a direction from its centre, and the direction itself."""
    d = np.array([cos(el) * cos(az), cos(el) * sin(az), sin(el)])
    lo, hi = 0.5, 8.0
    for _ in range(30):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if field((d * mid)[None])[0] < 0 else (lo, mid)
    return d * lo, d

EYE_AZ, EYE_EL = radians(33), radians(6)
def ear_mesh():
    """One ear, hanging from the origin: narrow at the top, wide and round at the bottom."""
    f = join([(ball((0, 0, -0.5), (1.0, 0.5, 1.1)), 0), (ball((-0.15, 0.1, -2.0), (1.55, 0.5, 1.7)), 0.7), (ball((-0.2, 0, -3.5), (1.8, 0.52, 1.75)), 0.7)])
    return mesh_of("ear", f, (-2.6, -1.2, -5.8), (2.4, 1.2, 1.2), paint(EAR))

def draw_head(matrix, jaw=0.0, eyes=1.0, ears=(0.0, 0.0), sway=0.0):
    """The head at matrix. eyes: 1 open, 0 shut. ears: how far the near and far ear are thrown outwards;
    sway: how far both trail backwards."""
    field, hole = head_field(jaw)
    patch_at, _ = on_head(field, -EYE_AZ - 0.1, EYE_EL + 0.06)
    # An uneven patch: a wide spot around the eye that runs up towards the ear.
    masks = [(join([(ball(patch_at, (1.7, 1.75, 1.75)), 0), (ball(patch_at + (-1.3, -0.2, 0.9), (1.4, 1.5, 1.3)), 0.8)]), CARAMEL)]
    if hole:
        masks.append((lambda p: hole(p) - 0.1, MOUTH))
    add(mesh_of("head", field, (-4, -4, -5), (5.2, 4, 4), paint(CREAM, *masks), voxel=0.09), M_COAT, matrix)
    if hole:
        add(mesh_of("tongue", ball((2.75, 0, -1.95 - 0.95 * jaw), (1.3, 0.8, 0.4)), (1, -1.2, -4.5), (5, 1.2, -1), paint(TONGUE)), M_COAT, matrix)
    nose = join([(ball((4.1, 0, -0.45), (0.6, 0.85, 0.55)), 0), (ball((4.18, 0, -0.78), (0.4, 0.45, 0.4)), 0.3)])
    add(mesh_of("nose", nose, (3.2, -1.2, -1.6), (5.2, 1.2, 0.5), voxel=0.07), M_DARK, matrix)
    for side in (-1, 1):
        at, _ = on_head(field, side * EYE_AZ, EYE_EL)
        if eyes > 0.3:
            out = Vector((cos(EYE_AZ), side * sin(EYE_AZ), 0.05)).normalized()
            q = out.to_track_quat("X", "Z").to_matrix().to_4x4()
            m = matrix @ T(*at) @ q @ S(1, 1, eyes)
            add(mesh_of("eye", ball((0, 0, 0), (0.24, 0.58, 0.82)), (-0.5, -0.8, -1.1), (0.5, 0.8, 1.1), voxel=0.06), M_DARK, m)
            # The far eye's glint sits further in, so it stays inside the outline of the head.
            add(mesh_of("glint", ball((0.2, 0.16 if side < 0 else -0.12, 0.34), (0.1, 0.18, 0.21)), (-0.1, -0.4, 0), (0.5, 0.5, 0.65), voxel=0.03), M_GLINT, m)
        else:
            arc = [on_head(field, side * EYE_AZ + u * 0.21, EYE_EL - 0.03 - 0.12 * (1 - u * u))[0] * 1.004 for u in np.linspace(-1, 1, 13)]
            tube(arc, 0.12, M_LINE, matrix)
    if not hole:
        # The smile: a line on the muzzle, below the nose, up at both ends.
        smile = [on_head(field, u * 0.34, radians(-27) + 0.10 * u * u)[0] * 1.003 for u in np.linspace(-1, 1, 17)]
        tube(smile, 0.085, M_LINE, matrix)
    for side, lift in zip((-1, 1), ears):
        ear = ear_mesh()
        flip = S(1, side, 1)
        hinge = T(-0.75, side * 2.6, 2.4) @ R(side * (radians(17) + lift), "X") @ R(radians(6) + sway, "Y") @ R(side * radians(-8), "Z")
        add(ear, M_COAT, matrix @ hinge @ flip)

# ---- the body ----
def draw_dog(pelvis, chest, head, legs, tail, thighs=(), jaw=0.0, eyes=1.0, ears=(0.0, 0.0), sway=0.0, breath=0.0, shadow=(0.0, 6.6), tag=True):
    """One frame. pelvis and chest are the two ends of the trunk; head is the skull's matrix; legs are
    (top, paw) pairs; tail is a list of points; thighs are the folded hind legs of a resting dog;
    tag is off when the neck lies on the ground, where it would be under the dog."""
    P, C = np.array(pelvis, float), np.array(chest, float)
    skull = np.array(head.translation)
    neck = skull + np.array(head.to_3x3() @ Vector((-0.9, 0, -1.6)))
    parts = [(limb(P, C, 2.3 + breath, 2.2 + breath * 0.7), 0), (limb(C, neck, 1.95, 1.75), 0.8)]
    for c, r in thighs:
        parts.append((ball(c, r), 0.45))
    for top, paw in legs:
        top, paw = np.array(top, float), np.array(paw, float)
        parts.append((limb(top, paw + (0, 0, 0.35), 1.08, 0.92), 0.5))
        parts.append((ball(paw + (0.3, 0, 0), (1.2, 0.98, 0.74)), 0.25))
    for i in range(len(tail) - 1):
        a, b = 0.62 + 0.10 * i / len(tail), 0.62 + 0.10 * (i + 1) / len(tail)
        parts.append((limb(tail[i], tail[i + 1], a, b), 0.55 if i == 0 else 0.15))
    # A saddle patch, in a frame that follows the spine, and a patch on the tail.
    ax = (C - P) / np.linalg.norm(C - P)
    up = np.array([-ax[2], 0, ax[0]])
    saddle = P + ax * 0.9 + up * 2.1 + np.array([0, -1.1, 0])
    root = np.array(tail[1], float)
    field = join(parts)
    colour = paint(CREAM, (ball(saddle, (2.1, 1.9, 1.7)), CARAMEL), (ball(root, 1.05), CARAMEL))
    flat = lambda p: np.maximum(field(p), -p[:, 2])      # nothing goes through the ground
    add(mesh_of("body", flat, (-9, -4.4, -0.4), (8, 4.4, max(neck[2], tail[-1][2]) + 2.4), colour, voxel=0.11), M_COAT)
    draw_head(head, jaw, eyes, ears, sway)
    axis = Vector(neck - C) if np.linalg.norm(neck - C) > 0.3 else Vector((0.3, 0, 1))
    q = axis.to_track_quat("Z", "Y").to_matrix().to_4x4()
    at = Vector(C + (neck - C) * 0.62)
    ring = lambda p: np.hypot((np.hypot(p[:, 0], p[:, 1]) - 1.98) / 1.0, np.maximum(np.abs(p[:, 2]) - 0.22, 0)) - 0.24
    m = T(*at) @ q
    add(mesh_of("collar", ring, (-2.6, -2.6, -0.8), (2.6, 2.6, 0.8)), M_COLLAR, m)
    if tag:
        # The tag hangs at the front, turned a little to the viewer.
        ta = radians(-62)
        tag_at = m @ Vector((2.3 * cos(ta), 2.3 * sin(ta), -0.35))
        add(mesh_of("tag", ball((0, 0, -0.45), (0.2, 0.62, 0.62)), (-0.5, -0.9, -1.4), (0.5, 0.9, 0.5), voxel=0.07), M_TAG, T(*tag_at) @ R(ta, "Z") @ R(radians(8), "Y"))
    sh = bpy.data.meshes.new("shadow")
    ring_pts = [(cos(a), sin(a), 0) for a in np.linspace(0, 2 * pi, 49)[:-1]]
    sh.from_pydata(ring_pts, [], [tuple(range(48))])
    ob = add(sh, M_SHADOW, T(shadow[0], 0.2, 0.01) @ S(shadow[1], 3.4, 1))
    ob.visible_shadow = False

def head_at(x, y, z, pitch=0.0, yaw=0.0, roll=0.0):
    """pitch up, yaw towards the viewer, roll (a tilt of the head to its side)."""
    return T(x, y, z) @ R(-yaw, "Z") @ R(-pitch, "Y") @ R(roll, "X")

def bump(t, start, end):
    """0 outside start..end, a smooth rise and fall inside."""
    return 0.0 if t <= start or t >= end else sin(pi * (t - start) / (end - start)) ** 2

def tail_points(root, lift, wag, length=3.0):
    """The tail from its root: lift is its angle above level, wag swings it sideways; it curls up."""
    pts, p = [np.array(root, float)], np.array(root, float)
    for i in range(6):
        a = lift + 0.13 * i
        side = wag * (0.4 + 0.2 * i)
        p = p + length / 6 * np.array([-cos(a) * cos(side), sin(side), sin(a)])
        pts.append(p)
    return pts

# ---- the animations: t runs 0..1 over one loop ----
def pose_walk(t):
    """A trot. Diagonal legs move together; a paw is planted for half the loop and travels back at the pet's
    own speed, then swings forward. The body bobs twice a loop, the ears follow a beat behind it."""
    travel = WALK_SPEED * ANIMS["walk"]["ms"] / 1000 / 2
    bob = 0.2 * cos(4 * pi * t + 0.5)
    def leg(x, y, phase):
        q = (t + phase) % 1.0
        if q < 0.5:
            dx, dz = travel / 2 - travel * (q / 0.5), 0.0
        else:
            u = (q - 0.5) / 0.5
            dx, dz = -travel / 2 + travel * (0.5 - 0.5 * cos(pi * u)), 1.15 * sin(pi * u)
        return ((x, y * 0.95, 3.0 + bob), (x + dx, y, 0.72 + dz))
    legs = [leg(1.7, -1.3, 0.0), leg(-3.0, 1.3, 0.0), leg(1.7, 1.3, 0.5), leg(-3.0, -1.3, 0.5)]
    beat = cos(4 * pi * t - 0.9)
    draw_dog(pelvis=(-2.7, 0, 4.15 + bob), chest=(1.1, 0, 4.35 + bob), head=head_at(2.9, 0, 9.0 + bob * 1.25, pitch=radians(2) + 0.035 * beat, yaw=radians(30)),
             legs=legs, tail=tail_points((-4.5, 0, 5.2 + bob), radians(58), 0.35 * sin(2 * pi * t)),
             ears=(0.10 + 0.13 * beat, 0.10 + 0.13 * beat), sway=0.10 + 0.07 * cos(4 * pi * t - 1.6), shadow=(-0.3, 6.4))

def pose_lie(t):
    """Asleep on its belly, chin on its paws: it breathes slowly and flicks an ear."""
    b = 0.5 - 0.5 * cos(2 * pi * t)
    flick = bump(t, 0.60, 0.72) + 0.6 * bump(t, 0.72, 0.82)
    draw_dog(pelvis=(-3.0, 0, 2.05), chest=(0.9, 0, 2.05), head=head_at(3.3, 0, 3.85 + 0.12 * b, pitch=radians(1), yaw=radians(34)),
             legs=[((1.6, -1.7, 1.3), (4.5, -1.75, 0.70)), ((1.6, 1.7, 1.3), (4.5, 1.75, 0.70))],
             thighs=[((-2.7, -1.75, 1.55), (1.9, 1.05, 1.5)), ((-2.7, 1.75, 1.55), (1.9, 1.05, 1.5)), ((-1.0, -2.2, 0.62), (1.25, 0.85, 0.62)), ((-1.0, 2.2, 0.62), (1.25, 0.85, 0.62))],
             tail=tail_points((-4.7, 0, 2.3), radians(12), 0.12, 2.8), eyes=0.0, tag=False, ears=(0.02 + 0.45 * flick, 0.02), breath=0.17 * b, shadow=(-0.2, 7.0))

def sitting(head, wag, **kw):
    draw_dog(pelvis=(-2.2, 0, 2.5), chest=(0.7, 0, 4.9), head=head,
             legs=[((1.3, -1.15, 4.0), (2.0, -1.25, 0.72)), ((1.3, 1.15, 4.0), (2.0, 1.25, 0.72))],
             thighs=[((-1.7, -1.6, 1.9), (1.95, 1.1, 1.85)), ((-1.7, 1.6, 1.9), (1.95, 1.1, 1.85)), ((-0.3, -2.1, 0.66), (1.3, 0.9, 0.66)), ((-0.3, 2.1, 0.66), (1.3, 0.9, 0.66))],
             tail=tail_points((-4.0, 0, 1.9), radians(28), wag, 3.0), shadow=(-0.5, 5.6), **kw)

def pose_sit(t):
    """Sitting and watching you: it tilts its head, blinks and wags."""
    tilt = smooth(t / 0.22) - smooth((t - 0.55) / 0.22)
    blink = 0.0 if 0.82 <= t < 0.9 else 1.0
    sitting(head_at(2.2, 0, 9.6 + 0.06 * sin(2 * pi * t), pitch=radians(3), yaw=radians(6) * tilt + radians(30), roll=radians(13) * tilt),
            wag=0.55 * sin(6 * pi * t), eyes=blink, ears=(0.04 + 0.1 * tilt, 0.04 + 0.16 * tilt))

def pose_bark(t):
    """Two barks a loop: the head is thrown up and forward, the mouth opens, the ears fly. The first cell is
    the quiet pose, held between bursts."""
    k = bump(t, 0.04, 0.46) + bump(t, 0.50, 0.92)
    late = bump(t, 0.12, 0.54) + bump(t, 0.58, 1.0)
    sitting(head_at(2.2 + 0.45 * k, 0, 9.6 + 0.35 * k, pitch=radians(3) + radians(13) * k, yaw=radians(30)),
            wag=0.3 * sin(4 * pi * t), jaw=k, ears=(0.04 + 0.6 * late, 0.04 + 0.6 * late), sway=0.12 * late)

POSES = {"walk": pose_walk, "lie": pose_lie, "sit": pose_sit, "bark": pose_bark}

os.makedirs(OUT, exist_ok=True)
for name, anim in ANIMS.items():
    if ONLY and name != ONLY:
        continue
    for i in range(anim["frames"]):
        if FRAMES is not None and i not in FRAMES:
            continue
        for ob in frame_objects:
            data = ob.data
            bpy.data.objects.remove(ob)
            (bpy.data.curves if isinstance(data, bpy.types.Curve) else bpy.data.meshes).remove(data)
        frame_objects.clear()
        POSES[name](i / anim["frames"])
        scene.render.filepath = os.path.join(OUT, f"{name}-{i:02d}.png")
        bpy.ops.render.render(write_still=True)
