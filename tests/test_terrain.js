// Terrain blocks (sculpted height grids), textured block materials, repeat, and the prop library.
//   node tests/test_terrain.js
import { readEvmap, writeEvmap } from '../src/evmap/format.js';
import { buildBlockTriangles, sculptHeights, terrainHeightAt, resampleHeights, terrainHeights, worldUVs } from '../src/model/geometry.js';
import { compileDocument } from '../src/model/compile.js';
import { newDocument } from '../src/model/document.js';
import { registerAsset, collisionTriangles } from '../src/model/assets.js';
import { packEvmap } from '../src/model/packs.js';
import { repeatSelection, libraryItemFrom, placeLibraryItem } from '../src/model/edit.js';

let failures = 0, checks = 0;
const check = (ok, msg) => { checks++; if (!ok) { failures++; console.log('FAIL', msg); } };
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

// terrain geometry and brushes
const t = { id: 'ter', shape: 'terrain', position: { x: 0, y: 0.5, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, size: { x: 40, y: 1, z: 40 }, grid: 16, materialId: 'mat_grass', collision: 'solid', shadows: true };
const flat = buildBlockTriangles(t);
check(flat.positions.length / 9 === 16 * 16 * 2 + 4 * 16 * 2 + 2, `a flat terrain is a closed slab (${flat.positions.length / 9} triangles)`);
for (let k = 0; k < 8; k++) t.heights = sculptHeights(t, 0, 0, { mode: 'raise', radius: 8, strength: 1 });
check(terrainHeightAt(t, 0, 0) > 3 && Math.abs(terrainHeightAt(t, 19.9, 19.9) - 0.5) < 1e-9, `raise builds a hill in the middle only (${terrainHeightAt(t, 0, 0).toFixed(2)} m)`);
const tris = buildBlockTriangles(t);
let topUp = true;
for (let i = 0; i < 16 * 16 * 2 * 9; i += 9) if (tris.normals[i + 1] <= 0) topUp = false;
check(topUp, 'every top face points up');
const lowered = sculptHeights({ ...t }, 10, 10, { mode: 'lower', radius: 4, strength: 1 });
check(Math.min(...lowered) < 0, 'lower digs below the slab top');
const deep = { ...t, heights: undefined };
for (let k = 0; k < 200; k++) deep.heights = sculptHeights(deep, 0, 0, { mode: 'lower', radius: 4, strength: 1 });
check(Math.min(...deep.heights) >= -t.size.y + 0.05 - 1e-9, 'digging stops above the slab bottom');
const smooth = sculptHeights(t, 0, 0, { mode: 'smooth', radius: 10, strength: 1 });
check(Math.max(...smooth) < Math.max(...t.heights), 'smooth lowers the peak');
const flatt = sculptHeights(t, 0, 0, { mode: 'flatten', radius: 30, strength: 1, target: 1 });
check([6, 7, 8, 9, 10].every((i) => Math.abs(flatt[8 * 17 + i] - 1) < 0.1), 'flatten pulls the middle to the target');
const re = resampleHeights(terrainHeights(t), 16, 32);
check(re.length === 33 * 33 && Math.abs(re[16 * 33 + 16] - t.heights[8 * 17 + 8]) < 0.02, 'changing the detail keeps the shape');

// textured block material + terrain in an exported map; collision follows the surface
const texPack = packEvmap({ meshes: [], materials: [], textures: [{ format: 0, data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) }] });
const texBytes = writeEvmap(texPack);
registerAsset('sha256:00000000000000000000000000000001', readEvmap(ab(texBytes)));
const doc = newDocument('terrain');
doc.blocks.push(t);
doc.materials.find((m) => m.id === 'mat_grass').texture = 'sha256:00000000000000000000000000000001';
const out = compileDocument(doc);
const back = readEvmap(ab(writeEvmap(out)));
const mats = back.materials || back.materialsEx.map((e) => e.material);
check(back.textures.length === 1 && mats.some((m) => m.colorMapIndex === 0), 'a textured material exports its image');
check(back.meshes.some((m) => m.uvBuffer && m.uvBuffer.length) && back.meshes.some((m) => !m.uvBuffer || !m.uvBuffer.length), 'textured blocks get UVs, plain ones do not');
const coll = collisionTriangles(doc);
let peak = -Infinity;
for (let i = 1; i < coll.length; i += 3) peak = Math.max(peak, coll[i]);
check(Math.abs(peak - (t.position.y + terrainHeightAt(t, 0, 0))) < 0.05, `the walk test collides with the hill (${peak.toFixed(2)} m)`);
// UVs: one repeat per tile metres, neighbours line up (world space)
const uv = worldUVs([0, 0, 0, 2, 0, 0], [0, 1, 0, 0, 1, 0], 2);
check(Math.abs(uv[2] - uv[0] - 1) < 1e-9, 'one texture repeat every tile metres');

// repeat
const d2 = newDocument('repeat');
const pillar = { id: 'p1', shape: 'cylinder', segments: 16, position: { x: 0, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, size: { x: 1, y: 4, z: 1 }, materialId: 'mat_concrete', collision: 'solid' };
d2.blocks.push(pillar);
const made = repeatSelection(d2, [{ kind: 'block', id: 'p1' }], { count: 5, step: { x: 3, y: 0, z: 0 }, rows: 2, rowStep: { x: 0, y: 0, z: 6 } });
const ps = d2.blocks.filter((b) => b.shape === 'cylinder');
check(made.length === 9 && ps.length === 10 && new Set(ps.map((b) => b.id)).size === 10, 'repeat makes count x rows - 1 copies with new ids');
check(ps.some((b) => b.position.x === 12 && b.position.z === 6), 'the last copy sits count-1 steps and one row along');

// library: saved around its own origin, placed anywhere, block materials come along
const item = libraryItemFrom(d2, ps.slice(0, 2).map((b) => ({ kind: 'block', id: b.id })), 'Two pillars');
const xs = item.groups.blocks.map((b) => b.position.x);
check(Math.abs(xs[0] + xs[1]) < 1e-9 && Math.abs(Math.min(...item.groups.blocks.map((b) => b.position.y - b.size.y / 2))) < 1e-9, 'a saved prop is centred and stands on y = 0');
const d3 = newDocument('other');
d3.materials = d3.materials.filter((m) => m.id !== 'mat_concrete');
const placed = placeLibraryItem(d3, JSON.parse(JSON.stringify(item)), { x: 50, y: 10, z: -20 });
check(placed.length === 2 && d3.materials.some((m) => m.id === 'mat_concrete'), 'placing a prop brings its material');
check(d3.blocks.filter((b) => b.shape === 'cylinder').every((b) => b.position.y === 12), 'it lands at the chosen spot');

console.log(failures ? `${failures} of ${checks} checks failed` : `all ${checks} checks passed`);
process.exit(failures ? 1 : 0);
