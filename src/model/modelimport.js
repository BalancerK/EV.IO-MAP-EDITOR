// Importing 3D models (.glb / .gltf / .obj) as map pieces: three.js loads the file, and this turns
// it into an asset pack (src/model/packs.js): meshes in the .evmap's own layout, materials, and
// textures re-encoded as PNG/JPEG. Official maps are built this way — detailed models made in a 3D
// tool, placed in the map, with simple invisible collision — so a model from Blender, Sketchfab or
// any glTF/OBJ source becomes a piece like the official maps' own.
//
// Coordinates: the editor shows the game's view, which mirrors the file in x. So file x = -x and,
// since the mirror reverses the winding, each triangle (a, b, c) is stored (a, c, b). glTF UVs have
// v going down from the top; .evmap textures load the other way up, so v becomes 1 - v.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MESH } from '../evmap/format.js';
import { collisionProxy } from './packs.js';

const MAX_VERTS = 60000;          // per mesh (the format indexes with 16 bits)
export const MODEL_EXTENSIONS = ['.glb', '.gltf', '.obj'];

/** Load the model among `files` (a .gltf may come with its .bin and images). Returns { name, scene, kind }. */
export async function loadModelFiles(files) {
    const list = [...files];
    const main = list.find((f) => /\.(glb|gltf)$/i.test(f.name)) || list.find((f) => /\.obj$/i.test(f.name));
    if (!main) throw new Error('Pick a .glb, .gltf or .obj file (with its .bin and texture files for a .gltf).');
    const urls = new Map(list.map((f) => [f.name.toLowerCase(), URL.createObjectURL(f)]));
    const manager = new THREE.LoadingManager();
    // A .gltf names its .bin and images by relative path: serve them from the picked files.
    manager.setURLModifier((url) => {
        const base = decodeURIComponent(url.split(/[\\/]/).pop() || '').toLowerCase();
        return urls.get(base) || url;
    });
    try {
        const name = main.name.replace(/\.[^.]+$/, '');
        if (/\.obj$/i.test(main.name)) {
            const text = await main.text();
            return { name, scene: new OBJLoader(manager).parse(text), kind: 'obj' };
        }
        const loader = new GLTFLoader(manager);
        const gltf = await new Promise((resolve, reject) => {
            if (/\.glb$/i.test(main.name)) main.arrayBuffer().then((buf) => loader.parse(buf, '', resolve, reject), reject);
            else loader.load(urls.get(main.name.toLowerCase()), resolve, undefined, reject);
        });
        return { name, scene: gltf.scene || gltf.scenes[0], kind: 'gltf' };
    } finally {
        setTimeout(() => { for (const u of urls.values()) URL.revokeObjectURL(u); }, 30000);
    }
}

// An image (ImageBitmap / HTMLImageElement / canvas) as PNG or JPEG bytes, at most `max` px.
export async function encodeImage(image, max, transparent) {
    const w0 = image.width || image.naturalWidth, h0 = image.height || image.naturalHeight;
    if (!w0 || !h0) return null;
    const k = Math.min(1, max / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0, w, h);
    const type = transparent ? 'image/png' : 'image/jpeg';
    const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type, quality: 0.88 }) : await new Promise((r) => canvas.toBlob(r, type, 0.88));
    return { format: transparent ? 0 : 1, data: new Uint8Array(await blob.arrayBuffer()) };
}

/**
 * Turn a loaded model into an asset pack. Returns
 *   { meshes, materials, textures, pieces: [{ mesh, proxy, materials, triangles }], size, triangles }
 * pieces are the parts to place (one unless the model is bigger than one mesh can hold).
 */
export async function sceneToPack(scene, { kind = 'gltf', maxTexture = 1024, collisionCell = 1 } = {}) {
    scene.updateMatrixWorld(true);
    const parts = [];
    scene.traverse((o) => { if (o.isMesh && o.geometry && o.geometry.getAttribute('position')) parts.push(o); });
    if (!parts.length) throw new Error('The file has no meshes.');

    // Materials and textures, shared between parts that share them.
    const materials = [], textures = [];
    const matIndex = new Map(), texIndex = new Map();
    const texture = async (tex, transparent) => {
        if (!tex || !tex.image) return undefined;
        if (!texIndex.has(tex.uuid)) {
            const t = await encodeImage(tex.image, maxTexture, transparent);
            texIndex.set(tex.uuid, t ? textures.length : -1);
            if (t) textures.push(t);
        }
        const i = texIndex.get(tex.uuid);
        return i >= 0 ? i : undefined;
    };
    const material = async (m) => {
        if (!m) m = new THREE.MeshStandardMaterial();
        if (matIndex.has(m.uuid)) return matIndex.get(m.uuid);
        const transparent = !!m.transparent || (m.opacity ?? 1) < 1 || (m.alphaTest ?? 0) > 0;
        const out = {
            color: m.color ? { r: m.color.r, g: m.color.g, b: m.color.b } : { r: 1, g: 1, b: 1 },
            colorAlpha: m.opacity ?? 1,
            metallic: m.metalness ?? 0, roughness: m.roughness ?? 0.8,
        };
        const map = await texture(m.map, transparent);
        if (map !== undefined) out.colorMapIndex = map;
        if (m.emissive && (m.emissive.r + m.emissive.g + m.emissive.b) > 0.01) { out.emissionColor = { r: m.emissive.r, g: m.emissive.g, b: m.emissive.b }; out.emissionIntensity = m.emissiveIntensity ?? 1; }
        matIndex.set(m.uuid, materials.length);
        materials.push(out);
        return materials.length - 1;
    };

    // Bounds of the whole model, to sit it on the ground centred at its origin.
    const box = new THREE.Box3().setFromObject(scene);
    const off = new THREE.Vector3(-(box.min.x + box.max.x) / 2, -box.min.y, -(box.min.z + box.max.z) / 2);

    // Pack every part's triangles into meshes of at most MAX_VERTS vertices, one submesh per material.
    const meshes = [], pieces = [];
    let cur = null;
    const newMesh = () => { cur = { v: [], n: [], uv: [], hasUv: false, subs: new Map() }; };
    const flush = () => {
        if (!cur || !cur.v.length) return;
        const order = [...cur.subs.keys()];
        const mesh = {
            features: MESH.NORMALS | (cur.hasUv ? MESH.UV : 0),
            vertexBuffer: Float32Array.from(cur.v), normalBuffer: Float32Array.from(cur.n),
            ...(cur.hasUv ? { uvBuffer: Float32Array.from(cur.uv) } : {}),
            submeshes: order.map((mi) => ({ indexBuffer: Uint16Array.from(cur.subs.get(mi)) })),
        };
        meshes.push(mesh);
        pieces.push({ mesh: meshes.length - 1, materials: order, triangles: order.reduce((s, mi) => s + cur.subs.get(mi).length / 3, 0) });
        cur = null;
    };
    newMesh();
    const p = new THREE.Vector3(), nrm = new THREE.Vector3(), nm = new THREE.Matrix3();
    let triangles = 0;
    for (const part of parts) {
        const g = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry;
        if (!g.getAttribute('normal')) g.computeVertexNormals();
        const pos = g.getAttribute('position'), nor = g.getAttribute('normal'), uv = g.getAttribute('uv');
        nm.getNormalMatrix(part.matrixWorld);
        const flip = part.matrixWorld.determinant() < 0;   // a mirrored node flips its triangles
        const mats = Array.isArray(part.material) ? part.material : [part.material];
        const groups = g.groups && g.groups.length ? g.groups : [{ start: 0, count: pos.count, materialIndex: 0 }];
        for (const grp of groups) {
            const mi = await material(mats[grp.materialIndex ?? 0] || mats[0]);
            for (let t = grp.start; t + 2 < grp.start + grp.count; t += 3) {
                if (cur.v.length / 3 + 3 > MAX_VERTS) { flush(); newMesh(); }
                if (!cur.subs.has(mi)) cur.subs.set(mi, []);
                const base = cur.v.length / 3;
                for (let k = 0; k < 3; k++) {
                    const i = t + k;
                    p.fromBufferAttribute(pos, i).applyMatrix4(part.matrixWorld).add(off);
                    nrm.fromBufferAttribute(nor, i).applyMatrix3(nm).normalize();
                    cur.v.push(-p.x, p.y, p.z);
                    cur.n.push(-nrm.x, nrm.y, nrm.z);
                    if (uv) { cur.hasUv = true; const u = uv.getX(i), v = uv.getY(i); cur.uv.push(u, kind === 'gltf' ? 1 - v : v); }
                    else cur.uv.push(0, 0);
                }
                // (a, b, c) in the model's space -> (a, c, b) in the file (the mirror reverses it).
                if (flip) cur.subs.get(mi).push(base, base + 1, base + 2);
                else cur.subs.get(mi).push(base, base + 2, base + 1);
                triangles++;
            }
        }
        if (g !== part.geometry) g.dispose();
    }
    flush();
    if (!materials.length) materials.push({ color: { r: 0.8, g: 0.8, b: 0.8 }, colorAlpha: 1, roughness: 0.8 });

    // A simple collision shell per piece (used when the piece's collision is "Simple").
    for (const piece of pieces) {
        const proxy = collisionProxy(meshes[piece.mesh], collisionCell);
        if (proxy) { meshes.push(proxy); piece.proxy = meshes.length - 1; }
    }
    const size = box.getSize(new THREE.Vector3());
    return { meshes, materials, textures, pieces, size: { x: size.x, y: size.y, z: size.z }, triangles };
}
