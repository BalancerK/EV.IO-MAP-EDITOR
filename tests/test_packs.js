// Asset packs (imported models, library props): the full material encoder, collision shells, and
// merging packs into an exported map (alone and on top of an opened official map).
//   node tests/test_packs.js
import fs from 'fs';
import { createRequire } from 'module';
import { readEvmap, writeEvmap, MAT } from '../src/evmap/format.js';
import { packEvmap, collisionProxy, meshTriangles } from '../src/model/packs.js';
import { registerAsset, collisionTriangles, modelTriangles } from '../src/model/assets.js';
import { compileDocument } from '../src/model/compile.js';
import { newDocument, newId } from '../src/model/document.js';
import { importEvmap } from '../src/model/importer.js';

let failures = 0, checks = 0;
const check = (ok, msg) => { checks++; if (!ok) { failures++; console.log('FAIL', msg); } };
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const cache = new URL('../../EV.IO-Custom-Server/map_cache/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const require = createRequire(import.meta.url);
let pw = null;
try { pw = require(new URL('../../EV.IO-Custom-Server/physics_world.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')); } catch { /* no server */ }

// 1. every official material re-encodes byte for byte without its raw bytes
let mats = 0, same = 0;
for (const f of fs.readdirSync(cache).filter((x) => x.endsWith('.evmap'))) {
    const m = readEvmap(toAB(fs.readFileSync(cache + f)));
    const list = m.materialsEx ? m.materialsEx : m.materials.map((material) => ({ shader: 0, material, raw: material.raw }));
    for (const e of list) {
        if (e.shader === 3) continue;
        const orig = e.raw || e.material.raw;
        const copy = { ...e, material: { ...e.material } };
        delete copy.raw; delete copy.material.raw;
        const mini = packEvmap({ meshes: [], materials: [], textures: [] });
        mini.materialsEx = [copy];
        const bytes = writeEvmap(mini);
        const back = readEvmap(bytes.buffer ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes).materialsEx[0];
        mats++;
        const a = Buffer.from(back.raw), b = Buffer.from(orig);
        if (a.equals(b)) same++; else if (mats - same < 4) console.log('  differs:', f, e.shader, a.length, b.length);
    }
}
check(same === mats, `every official material re-encodes exactly (${same}/${mats})`);

// 2. a detailed mesh: a 10x4x10 hollow "building" (floor + 4 walls) made of many small triangles
function tessellatedBox(x0, y0, z0, x1, y1, z1, n) {
    const vb = [], ib = [];
    const quad = (p, u, v) => {
        const o = vb.length / 3;
        for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) vb.push(p[0] + u[0] * i / n + v[0] * j / n, p[1] + u[1] * i / n + v[1] * j / n, p[2] + u[2] * i / n + v[2] * j / n);
        for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const a = o + i * (n + 1) + j; ib.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2); }
    };
    quad([x0, y0, z0], [x1 - x0, 0, 0], [0, 0, z1 - z0]);                 // floor
    quad([x0, y0, z0], [x1 - x0, 0, 0], [0, y1 - y0, 0]);                 // walls
    quad([x0, y0, z1], [x1 - x0, 0, 0], [0, y1 - y0, 0]);
    quad([x0, y0, z0], [0, 0, z1 - z0], [0, y1 - y0, 0]);
    quad([x1, y0, z0], [0, 0, z1 - z0], [0, y1 - y0, 0]);
    return { features: 0, vertexBuffer: Float32Array.from(vb), submeshes: [{ indexBuffer: Uint16Array.from(ib) }] };
}
const detailed = tessellatedBox(-5, 0, -5, 5, 4, 5, 20);
const proxy = collisionProxy(detailed, 1);
check(proxy && meshTriangles(proxy) < meshTriangles(detailed) / 4, `the collision shell is far simpler (${meshTriangles(proxy)} vs ${meshTriangles(detailed)} triangles)`);
// shell faces point outward (game space, after the mirror): the floor's top face points up
{
    const tris = modelTriangles({ mesh: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } }, { meshes: [proxy] }, []);
    let up = 0, down = 0;
    for (let i = 0; i < tris.length; i += 9) {
        const ax = tris[i + 3] - tris[i], ay = tris[i + 4] - tris[i + 1], az = tris[i + 5] - tris[i + 2];
        const bx = tris[i + 6] - tris[i], by = tris[i + 7] - tris[i + 1], bz = tris[i + 8] - tris[i + 2];
        const ny = az * bx - ax * bz;   // y of cross(a, b)
        const cy = (tris[i + 1] + tris[i + 4] + tris[i + 7]) / 3;
        if (Math.abs(ny) > 1e-6) { if (cy > 0.5 && ny > 0) up++; if (cy < 0.01 && ny < 0) down++; }
    }
    check(up > 0 && down > 0, `shell faces point outward (top faces up ${up}, bottom faces down ${down})`);
}

// 3. a pack with a textured material, used by a piece in a fresh map
const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c6360f8cf00000301010018dd8db00000000049454e44ae426082', 'hex');
const packMap = packEvmap({
    meshes: [detailed, proxy],
    materials: [{ color: { r: 1, g: 1, b: 1 }, colorAlpha: 1, colorMapIndex: 0, roughness: 0.8 }],
    textures: [{ format: 0, data: png }],
});
const packBytes = writeEvmap(packMap);
const pack = readEvmap(packBytes.buffer ? packBytes.buffer.slice(packBytes.byteOffset, packBytes.byteOffset + packBytes.byteLength) : packBytes);
registerAsset('pack:test', pack);
check(pack.meshes.length === 2 && pack.textures.length === 1, 'a pack writes and reads as an .evmap');
const piece = (mode) => ({ id: newId('mdl'), name: 'Building', asset: 'pack:test', mesh: 0, proxy: 1, materials: [0], position: { x: 20, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 }, render: true, collide: mode !== 'none', collisionMode: mode, shadows: true, collisionLayer: 1 });
const doc = newDocument('packs');
doc.models.push(piece('simple'));
let out = compileDocument(doc);
const nodes = out.rootObject.children.filter((n) => n.targetObjectIndex !== undefined && n.features);
const drawn = nodes.filter((n) => n.features & 2), solid = nodes.filter((n) => n.features & 4);
check(out.textures.length === 1 && out.materials.some((m) => m.colorMapIndex === 0), 'the pack\'s texture and textured material come along');
check(drawn.some((n) => !(n.features & 4)) && solid.some((n) => !(n.features & 2) && out.meshes[n.targetObjectIndex] === pack.meshes[1]), 'simple collision: the model drawn only, its shell collided only');
// the walk test collides with the shell, not the detailed mesh
const walkTris = collisionTriangles(doc).length / 9;
check(walkTris >= meshTriangles(proxy) && walkTris < meshTriangles(detailed), `the walk test uses the shell (${walkTris} triangles)`);
// full and none
doc.models[0] = piece('full'); out = compileDocument(doc);
check(out.rootObject.children.some((n) => (n.features & 6) === 6 && out.meshes[n.targetObjectIndex] === pack.meshes[0]) && !out.meshes.includes(pack.meshes[1]), 'full collision: one node, drawn and solid, no shell exported');
doc.models[0] = piece('none'); out = compileDocument(doc);
check(!out.rootObject.children.some((n) => n.features & 4 && n.targetObjectIndex !== undefined && out.meshes[n.targetObjectIndex] === pack.meshes[0]), 'no collision: drawn only');
// the exported file parses in the custom server, with the shell as collision
doc.models[0] = piece('simple');
const fileBytes = writeEvmap(compileDocument(doc));
if (pw) {
    const parsed = pw.parseEvmapBuffer(Buffer.from(fileBytes), 'packs');
    check(parsed.indices.length / 3 > 0, `the custom server parses the map (${parsed.indices.length / 3} triangles)`);
}

// 4. a pack piece on top of an opened official map: the map's materials/textures stay first
if (fs.existsSync(cache + 'Depot_2.evmap')) {
    const base = readEvmap(toAB(fs.readFileSync(cache + 'Depot_2.evmap')));
    const { doc: d } = importEvmap(base, { key: 'base:depot', name: 'Depot' });
    registerAsset('base:depot', base);
    d.models.push(piece('simple'));
    const o = compileDocument(d);
    const list = o.materialsEx || o.materials;
    const baseList = base.materialsEx || base.materials;
    const last = (o.materialsEx ? list[list.length - 1].material : list[list.length - 1]);
    check(o.textures.length === base.textures.length + 1 && last.colorMapIndex === base.textures.length, 'on an official map the pack\'s texture is renumbered after the map\'s own');
    check(Buffer.from((o.materialsEx ? list[0].raw : list[0].raw) || []).equals(Buffer.from((base.materialsEx ? baseList[0].raw : baseList[0].raw) || [])), 'the map\'s own materials are untouched');
    const bytes = writeEvmap(o);
    const back = readEvmap(bytes.buffer ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes);
    check(back.meshes.length === o.meshes.length, 'it writes and reads back');
}

console.log(failures ? `${failures} of ${checks} checks failed` : `all ${checks} checks passed`);
process.exit(failures ? 1 : 0);
