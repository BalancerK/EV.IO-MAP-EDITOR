// Block shapes as flat-shaded triangle soups, in GAME coordinates (right-handed, y up — the same
// space the ev.io client renders in, and the space the editor works in). Each shape is built
// around a unit-free local frame: x across, y up, z along; size scales it, then the block's
// rotation (Euler XYZ, degrees — THREE.Euler's default order) and position place it.
//
// A block's `position` is the centre of its bounding box.

export const SHAPES = ['box', 'ramp', 'stairs', 'cylinder', 'wedge-corner', 'terrain'];

// Each face: an array of corner points (convex polygon, counter-clockwise seen from outside).
function boxFaces(sx, sy, sz) {
    const x = sx / 2, y = sy / 2, z = sz / 2;
    const p = (a, b, c) => [a * x, b * y, c * z];
    return [
        [p(-1, -1, 1), p(1, -1, 1), p(1, 1, 1), p(-1, 1, 1)],     // +z
        [p(1, -1, -1), p(-1, -1, -1), p(-1, 1, -1), p(1, 1, -1)], // -z
        [p(1, -1, 1), p(1, -1, -1), p(1, 1, -1), p(1, 1, 1)],     // +x
        [p(-1, -1, -1), p(-1, -1, 1), p(-1, 1, 1), p(-1, 1, -1)], // -x
        [p(-1, 1, 1), p(1, 1, 1), p(1, 1, -1), p(-1, 1, -1)],     // +y
        [p(-1, -1, -1), p(1, -1, -1), p(1, -1, 1), p(-1, -1, 1)], // -y
    ];
}

// Ramp: full height at +z, zero height at -z (walk up it towards +z).
function rampFaces(sx, sy, sz) {
    const x = sx / 2, y = sy / 2, z = sz / 2;
    return [
        [[-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z]],          // back wall (+z)
        [[-x, -y, -z], [-x, y, z], [x, y, z], [x, -y, -z]],        // slope
        [[x, -y, z], [x, -y, -z], [x, y, z]],                      // +x side
        [[-x, -y, -z], [-x, -y, z], [-x, y, z]],                   // -x side
        [[-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z]],      // bottom
    ];
}

// Corner wedge: a ramp that rises towards +x and +z (for ramp corners).
function cornerFaces(sx, sy, sz) {
    const x = sx / 2, y = sy / 2, z = sz / 2;
    return [
        [[-x, -y, z], [x, -y, z], [x, y, z]],                      // +z wall (triangle)
        [[x, -y, z], [x, -y, -z], [x, y, z]],                      // +x wall (triangle)
        [[-x, -y, -z], [-x, -y, z], [x, y, z]],                    // slope, -x half
        [[-x, -y, -z], [x, y, z], [x, -y, -z]],                    // slope, -z half
        [[-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z]],      // bottom
    ];
}

// Stairs: `steps` treads rising towards +z, each a box from the floor up.
function stairFaces(sx, sy, sz, steps) {
    const n = Math.max(1, Math.min(64, Math.round(steps || 6)));
    const faces = [];
    for (let i = 0; i < n; i++) {
        const h = (sy * (i + 1)) / n, d = sz / n;
        const cz = -sz / 2 + d * i + d / 2;
        for (const f of boxFaces(sx, h, d)) {
            faces.push(f.map(([a, b, c]) => [a, b - sy / 2 + h / 2, c + cz]));
        }
    }
    return faces;
}

function cylinderFaces(sx, sy, sz, segments) {
    const n = Math.max(6, Math.min(48, Math.round(segments || 16)));
    const rx = sx / 2, rz = sz / 2, y = sy / 2;
    const ring = [];
    for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        ring.push([Math.cos(a) * rx, Math.sin(a) * rz]);
    }
    const faces = [];
    for (let i = 0; i < n; i++) {
        const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % n];
        faces.push([[ax, -y, az], [ax, y, az], [bx, y, bz], [bx, -y, bz]]);
    }
    faces.push(ring.map(([a, b]) => [a, y, b]).reverse());   // top
    faces.push(ring.map(([a, b]) => [a, -y, b]));            // bottom
    return faces;
}

// ------------------------------------------------------------------ terrain
// A terrain block is a slab whose top is a height grid: `grid` cells a side, `heights` row by row
// ((grid + 1)^2 values, x fastest), each raising the top above the slab's flat top (y = size.y / 2).
// Sculpted with the Sculpt tool; collision follows the surface exactly, like the official maps'
// ground meshes. Sides drop to the slab's bottom, so it stays a closed solid.
export const TERRAIN_GRID = 32;
export function terrainGrid(block) { return Math.max(2, Math.min(96, Math.round(block.grid || TERRAIN_GRID))); }
export function terrainHeights(block) {
    const n = terrainGrid(block), count = (n + 1) * (n + 1);
    const h = Array.isArray(block.heights) && block.heights.length === count ? block.heights : null;
    return h || new Array(count).fill(0);
}
/** Heights on an n-cell grid resampled to m cells (bilinear). */
export function resampleHeights(h, n, m) {
    const out = new Array((m + 1) * (m + 1));
    const at = (i, j) => h[Math.min(n, j) * (n + 1) + Math.min(n, i)];
    for (let j = 0; j <= m; j++) for (let i = 0; i <= m; i++) {
        const x = (i / m) * n, z = (j / m) * n, i0 = Math.floor(x), j0 = Math.floor(z), fx = x - i0, fz = z - j0;
        out[j * (m + 1) + i] = round2((at(i0, j0) * (1 - fx) + at(i0 + 1, j0) * fx) * (1 - fz) + (at(i0, j0 + 1) * (1 - fx) + at(i0 + 1, j0 + 1) * fx) * fz);
    }
    return out;
}
const round2 = (v) => Math.round(v * 100) / 100;

/**
 * One brush dab at local (x, z) (block space, metres from its centre). mode: 'raise' | 'lower' |
 * 'smooth' | 'flatten' (to `target`, a height above the slab top). Returns new heights.
 */
export function sculptHeights(block, x, z, { mode = 'raise', radius = 4, strength = 0.5, target = 0 } = {}) {
    const n = terrainGrid(block), h = terrainHeights(block).slice();
    const sx = block.size.x, sz = block.size.z, floor = -block.size.y + 0.05;
    const cx = sx / n, cz = sz / n;
    const i0 = Math.max(0, Math.floor((x - radius + sx / 2) / cx)), i1 = Math.min(n, Math.ceil((x + radius + sx / 2) / cx));
    const j0 = Math.max(0, Math.floor((z - radius + sz / 2) / cz)), j1 = Math.min(n, Math.ceil((z + radius + sz / 2) / cz));
    const src = mode === 'smooth' ? terrainHeights(block) : null;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const px = -sx / 2 + i * cx, pz = -sz / 2 + j * cz;
        const d = Math.hypot(px - x, pz - z) / radius;
        if (d >= 1) continue;
        const w = (1 - d * d) * (1 - d * d) * strength;   // smooth falloff
        const k = j * (n + 1) + i;
        let v = h[k];
        if (mode === 'raise') v += w * 0.5;
        else if (mode === 'lower') v -= w * 0.5;
        else if (mode === 'flatten') v += (target - v) * Math.min(1, w);
        else if (mode === 'smooth') {
            let s = 0, c = 0;
            for (const [di, dj] of [[-1, 0], [1, 0], [0, -1], [0, 1], [0, 0]]) {
                const a = i + di, b = j + dj;
                if (a < 0 || b < 0 || a > n || b > n) continue;
                s += src[b * (n + 1) + a]; c++;
            }
            v += (s / c - v) * Math.min(1, w);
        }
        h[k] = round2(Math.max(floor, Math.min(200, v)));
    }
    return h;
}
/** Height of the terrain's top at local (x, z): slab top + the interpolated grid height. */
export function terrainHeightAt(block, x, z) {
    const n = terrainGrid(block), h = terrainHeights(block);
    const fx = Math.max(0, Math.min(n, (x / block.size.x + 0.5) * n)), fz = Math.max(0, Math.min(n, (z / block.size.z + 0.5) * n));
    const i = Math.min(n - 1, Math.floor(fx)), j = Math.min(n - 1, Math.floor(fz)), u = fx - i, v = fz - j;
    const at = (a, b) => h[b * (n + 1) + a];
    return block.size.y / 2 + (at(i, j) * (1 - u) + at(i + 1, j) * u) * (1 - v) + (at(i, j + 1) * (1 - u) + at(i + 1, j + 1) * u) * v;
}
function terrainFaces(block) {
    const n = terrainGrid(block), h = terrainHeights(block);
    const X = block.size.x / 2, Y = block.size.y / 2, Z = block.size.z / 2;
    const xs = (i) => -X + (2 * X * i) / n, zs = (j) => -Z + (2 * Z * j) / n;
    const top = (i, j) => [xs(i), Y + h[j * (n + 1) + i], zs(j)];
    const faces = [];
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const A = top(i, j), B = top(i + 1, j), C = top(i + 1, j + 1), D = top(i, j + 1);
        faces.push([D, C, B], [D, B, A]);
    }
    for (let i = 0; i < n; i++) {
        faces.push([[xs(i), -Y, Z], [xs(i + 1), -Y, Z], top(i + 1, n), top(i, n)]);        // +z
        faces.push([[xs(i + 1), -Y, -Z], [xs(i), -Y, -Z], top(i, 0), top(i + 1, 0)]);      // -z
    }
    for (let j = 0; j < n; j++) {
        faces.push([[X, -Y, zs(j + 1)], [X, -Y, zs(j)], top(n, j), top(n, j + 1)]);        // +x
        faces.push([[-X, -Y, zs(j)], [-X, -Y, zs(j + 1)], top(0, j + 1), top(0, j)]);      // -x
    }
    faces.push([[-X, -Y, -Z], [X, -Y, -Z], [X, -Y, Z], [-X, -Y, Z]]);                   // bottom
    return faces;
}

export function shapeFaces(block) {
    const { x: sx, y: sy, z: sz } = block.size;
    switch (block.shape) {
        case 'ramp': return rampFaces(sx, sy, sz);
        case 'wedge-corner': return cornerFaces(sx, sy, sz);
        case 'stairs': return stairFaces(sx, sy, sz, block.steps);
        case 'cylinder': return cylinderFaces(sx, sy, sz, block.segments);
        case 'terrain': return terrainFaces(block);
        default: return boxFaces(sx, sy, sz);
    }
}

// Rotation matrix for THREE.Euler order 'XYZ' (R = Rx * Ry * Rz), degrees in.
export function rotationMatrix(rot) {
    const d = Math.PI / 180;
    const a = (rot?.x || 0) * d, b = (rot?.y || 0) * d, c = (rot?.z || 0) * d;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cc = Math.cos(c), sc = Math.sin(c);
    // Row-major 3x3, identical to THREE.Matrix4.makeRotationFromEuler for 'XYZ'.
    return [
        cb * cc, -cb * sc, sb,
        ca * sc + sa * sb * cc, ca * cc - sa * sb * sc, -sa * cb,
        sa * sc - ca * sb * cc, sa * cc + ca * sb * sc, ca * cb,
    ];
}

const apply = (m, [x, y, z]) => [m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z];

// Triangulated, world-placed block: { positions: number[], normals: number[] } (3 per vertex),
// triangles counter-clockwise seen from outside, flat normals.
export function buildBlockTriangles(block) {
    const m = rotationMatrix(block.rotation);
    const t = block.position;
    const positions = [], normals = [];
    for (const face of shapeFaces(block)) {
        const pts = face.map((p) => { const r = apply(m, p); return [r[0] + t.x, r[1] + t.y, r[2] + t.z]; });
        // Face normal from the first non-degenerate corner triple (Newell's method is overkill here).
        const nrm = newell(pts);
        if (!nrm) continue;
        for (let i = 1; i + 1 < pts.length; i++) {
            for (const p of [pts[0], pts[i], pts[i + 1]]) { positions.push(p[0], p[1], p[2]); normals.push(nrm[0], nrm[1], nrm[2]); }
        }
    }
    return { positions, normals };
}

function newell(pts) {
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < pts.length; i++) {
        const [x1, y1, z1] = pts[i], [x2, y2, z2] = pts[(i + 1) % pts.length];
        nx += (y1 - y2) * (z1 + z2); ny += (z1 - z2) * (x1 + x2); nz += (x1 - x2) * (y1 + y2);
    }
    const len = Math.hypot(nx, ny, nz);
    return len > 1e-12 ? [nx / len, ny / len, nz / len] : null;
}

// Axis-aligned bounds of a list of blocks (for shadow-camera sizing and validation).
export function blocksBounds(blocks) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const b of blocks) {
        const { positions } = buildBlockTriangles(b);
        for (let i = 0; i < positions.length; i++) {
            const a = i % 3;
            if (positions[i] < min[a]) min[a] = positions[i];
            if (positions[i] > max[a]) max[a] = positions[i];
        }
    }
    return { min, max };
}

// Texture coordinates for textured block materials: world-space box mapping, so a texture tiles
// evenly across every block whatever its size, and neighbouring blocks line up. Each face takes the
// two world axes it spans (floors x/z, walls x/y or z/y); one repeat covers `tile` metres. v grows
// upward on walls, so images stand upright (the game, like the editor, draws v = 1 at the top).
export function worldUVs(positions, normals, tile = 2) {
    const k = 1 / (tile > 0 ? tile : 2);
    const uv = new Array((positions.length / 3) * 2);
    for (let i = 0, j = 0; i < positions.length; i += 3, j += 2) {
        const ax = Math.abs(normals[i]), ay = Math.abs(normals[i + 1]), az = Math.abs(normals[i + 2]);
        const x = positions[i], y = positions[i + 1], z = positions[i + 2];
        if (ay >= ax && ay >= az) { uv[j] = x * k; uv[j + 1] = -z * k; }
        else if (ax >= az) { uv[j] = (normals[i] > 0 ? -z : z) * k; uv[j + 1] = y * k; }
        else { uv[j] = (normals[i + 2] > 0 ? x : -x) * k; uv[j + 1] = y * k; }
    }
    return uv;
}
