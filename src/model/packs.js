// Asset packs: the meshes, materials and textures behind pieces that do not come from the map's own
// opened .evmap (doc.base): imported 3D models and props from the library. A pack is stored as a
// small .evmap file (so readEvmap/writeEvmap, the viewport and the exporter handle it like any map)
// and registered under its content hash; a piece names it in `asset`.
// Pure JavaScript (no three.js, no DOM): unit-tested in Node (tests/test_packs.js).
import { MESH } from '../evmap/format.js';

/** A writable .evmap holding only geometry: one node per mesh, defaults for everything else. */
export function packEvmap({ meshes, materials, textures = [], names = [] }) {
    const id = { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } };
    return {
        meshes, textures, materials,
        rootObject: {
            features: 0, transform: id,
            children: meshes.map((m, i) => ({ features: 2 | 4, transform: id, children: [], targetObjectIndex: i, materialIndices: (m.submeshes || []).map((_, h) => Math.min(h, materials.length - 1)), collisionLayer: 1, name: names[i] || '' })),
        },
        weaponSpawns: [], playerSpawns: [], directionalLights: [],
        shadowSettings: { position: { x: 0, y: 0, z: 0 }, far: 100, halfWidth: 50, halfHeight: 50 },
        gradientSkybox: { features: 0, bottom: { r: 1, g: 1, b: 1 }, horizon: { r: 1, g: 1, b: 1 }, top: { r: 1, g: 1, b: 1 } },
        fogColor: { r: 1, g: 1, b: 1 }, fogDensity: 0,
    };
}

// ------------------------------------------------------------------ simple collision
/**
 * A collision shell for a mesh: the cells (size `cell`) its surface passes through, merged into as
 * few boxes as possible, as one mesh in the same (file) space. Players walk on and against it like
 * the real shape, at a fraction of the triangles — the way official maps pair detailed visuals
 * with simple invisible collision.
 */
export function collisionProxy(mesh, cell = 1) {
    const v = mesh.vertexBuffer;
    if (!v || v.length < 9) return null;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < v.length; i += 3) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], v[i + a]); max[a] = Math.max(max[a], v[i + a]); }
    // Keep the grid within ~1.5 million cells: coarser cells for huge meshes.
    let c = cell;
    while (((max[0] - min[0]) / c + 1) * ((max[1] - min[1]) / c + 1) * ((max[2] - min[2]) / c + 1) > 1.5e6) c *= 1.5;
    const nx = Math.max(1, Math.ceil((max[0] - min[0]) / c) + 1), ny = Math.max(1, Math.ceil((max[1] - min[1]) / c) + 1), nz = Math.max(1, Math.ceil((max[2] - min[2]) / c) + 1);
    const grid = new Uint8Array(nx * ny * nz);
    const at = (x, y, z) => x + nx * (y + ny * z);
    const mark = (px, py, pz) => {
        const x = Math.min(nx - 1, Math.floor((px - min[0]) / c)), y = Math.min(ny - 1, Math.floor((py - min[1]) / c)), z = Math.min(nz - 1, Math.floor((pz - min[2]) / c));
        grid[at(x, y, z)] = 1;
    };
    for (const sub of mesh.submeshes) {
        const ib = sub.indexBuffer;
        for (let i = 0; i + 2 < ib.length; i += 3) {
            const A = ib[i] * 3, B = ib[i + 1] * 3, C = ib[i + 2] * 3;
            const e1 = Math.hypot(v[B] - v[A], v[B + 1] - v[A + 1], v[B + 2] - v[A + 2]), e2 = Math.hypot(v[C] - v[A], v[C + 1] - v[A + 1], v[C + 2] - v[A + 2]);
            const steps = Math.max(1, Math.ceil(Math.max(e1, e2) / (c * 0.5)));
            for (let s = 0; s <= steps; s++) for (let t = 0; t <= steps - s; t++) {
                const u = s / steps, w = t / steps, k = 1 - u - w;
                mark(k * v[A] + u * v[B] + w * v[C], k * v[A + 1] + u * v[B + 1] + w * v[C + 1], k * v[A + 2] + u * v[B + 2] + w * v[C + 2]);
            }
        }
    }
    // Greedy merge: runs along x, grown along z, then along y.
    const used = new Uint8Array(grid.length);
    const boxes = [];
    for (let y = 0; y < ny; y++) for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) {
        if (!grid[at(x, y, z)] || used[at(x, y, z)]) continue;
        let x1 = x; while (x1 + 1 < nx && grid[at(x1 + 1, y, z)] && !used[at(x1 + 1, y, z)]) x1++;
        const rowFree = (yy, zz) => { for (let xx = x; xx <= x1; xx++) if (!grid[at(xx, yy, zz)] || used[at(xx, yy, zz)]) return false; return true; };
        let z1 = z; while (z1 + 1 < nz && rowFree(y, z1 + 1)) z1++;
        const layerFree = (yy) => { for (let zz = z; zz <= z1; zz++) if (!rowFree(yy, zz)) return false; return true; };
        let y1 = y; while (y1 + 1 < ny && layerFree(y1 + 1)) y1++;
        for (let yy = y; yy <= y1; yy++) for (let zz = z; zz <= z1; zz++) for (let xx = x; xx <= x1; xx++) used[at(xx, yy, zz)] = 1;
        boxes.push([min[0] + x * c, min[1] + y * c, min[2] + z * c, min[0] + (x1 + 1) * c, min[1] + (y1 + 1) * c, min[2] + (z1 + 1) * c]);
    }
    return boxesMesh(boxes);
}

// Boxes [x0,y0,z0,x1,y1,z1] as one mesh in file space, wound like the game's files (the viewport and
// the game reverse it with the x mirror).
function boxesMesh(boxes) {
    const vb = [], ib = [];
    for (const [x0, y0, z0, x1, y1, z1] of boxes) {
        const o = vb.length / 3;
        vb.push(x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1);
        // Outward faces counter-clockwise in file space: the files' own convention (compile.js
        // stores blocks the same way); the x mirror on load and the viewport's swap cancel out.
        const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [3, 7, 6, 2], [0, 4, 7, 3], [1, 2, 6, 5]];
        for (const [a, b, c, d] of quads) ib.push(o + a, o + b, o + c, o + a, o + c, o + d);
    }
    if (vb.length / 3 > 65535) return null;
    return { features: 0, vertexBuffer: Float32Array.from(vb), submeshes: [{ indexBuffer: Uint16Array.from(ib) }] };
}

// ------------------------------------------------------------------ merging packs at export
const TEX_FIELDS = ['colorMapIndex', 'emissionMapIndex', 'metallicMapIndex', 'roughnessMapIndex', 'occlusionMapIndex', 'normalMapIndex'];

/**
 * Collects what pieces from packs use, renumbered after what is already in the output:
 *   out = { meshes, materials (Ex-shaped entries {shader, material}), textures }
 * Returns lookups to point each piece at its new mesh and material numbers.
 */
export function mergePack(out, asset, usedMeshes, usedMaterials) {
    const meshMap = new Map(), matMap = new Map(), texMap = new Map();
    const list = asset.materialsEx || (asset.materials || []).map((material) => ({ shader: 0, material }));
    const texture = (i) => {
        if (i === undefined || i < 0 || !asset.textures[i]) return i;
        if (!texMap.has(i)) { texMap.set(i, out.textures.length); out.textures.push(asset.textures[i]); }
        return texMap.get(i);
    };
    for (const i of [...usedMaterials].sort((a, b) => a - b)) {
        const e = list[i];
        if (!e) continue;
        let copy;
        if (e.shader === 0 && e.material) {
            const m = { ...e.material };
            delete m.raw;
            for (const f of TEX_FIELDS) if (m[f] !== undefined) m[f] = texture(m[f]);
            copy = { shader: 0, material: m };
        } else if (e.shader === 1 && e.material) {
            copy = { shader: 1, material: { ...e.material, mainTextureIndex: texture(e.material.mainTextureIndex) } };
        } else copy = { shader: e.shader, material: e.material };
        matMap.set(i, out.materials.length);
        out.materials.push(copy);
    }
    for (const i of [...usedMeshes].sort((a, b) => a - b)) {
        if (!asset.meshes[i]) continue;
        meshMap.set(i, out.meshes.length);
        out.meshes.push(asset.meshes[i]);
    }
    return { mesh: (i) => meshMap.get(i), material: (i) => matMap.get(i) ?? 0 };
}

/** Triangle count of a mesh. */
export const meshTriangles = (mesh) => (mesh ? mesh.submeshes.reduce((s, sm) => s + sm.indexBuffer.length / 3, 0) : 0);
export { MESH };
