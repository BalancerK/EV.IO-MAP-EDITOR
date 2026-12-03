// Textures for block materials. Official maps get their look from a handful of tiling textures
// (5-16 per map); this gives blocks the same: a few ready-made ones drawn here, or any image.
//
// A texture is stored like an imported model: a tiny .evmap holding just the image (a "pack", see
// src/model/packs.js), kept in the browser under its content hash. A material names it with
// `texture: <key>`; compile.js gives its blocks world-space UVs and writes the image into the map.
import { packEvmap } from './packs.js';
import { writeEvmap, readEvmap } from '../evmap/format.js';
import { encodeImage } from './modelimport.js';

const SIZE = 256;

// Seeded random, so the same ready-made texture is the same bytes (one stored copy) every time.
function rng(seed) {
    let s = seed >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
const shade = (hex, k) => {
    const n = parseInt(hex.slice(1), 16);
    const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.max(0, Math.min(255, Math.round(v * k))));
    return `rgb(${c[0]},${c[1]},${c[2]})`;
};
function noise(g, r, base, amount, cell = 4) {
    for (let y = 0; y < SIZE; y += cell) for (let x = 0; x < SIZE; x += cell) { g.fillStyle = shade(base, 1 - amount / 2 + r() * amount); g.fillRect(x, y, cell, cell); }
}

// Each draws one seamless tile (what repeats every `tile` metres).
export const BUILTIN_TEXTURES = [
    { id: 'bricks', name: 'Bricks', tile: 2, draw(g, r) {
        g.fillStyle = '#c9c1b5'; g.fillRect(0, 0, SIZE, SIZE);
        const rows = 8, h = SIZE / rows, w = SIZE / 4;
        for (let y = 0; y < rows; y++) for (let x = -1; x < 5; x++) {
            const ox = (y % 2) * w / 2;
            g.fillStyle = shade('#a5533c', 0.8 + r() * 0.35);
            g.fillRect(x * w + ox + 2, y * h + 2, w - 4, h - 4);
        }
    } },
    { id: 'planks', name: 'Wood planks', tile: 2, draw(g, r) {
        const n = 6, w = SIZE / n;
        for (let i = 0; i < n; i++) {
            g.fillStyle = shade('#9a6b40', 0.85 + r() * 0.3); g.fillRect(i * w, 0, w, SIZE);
            for (let k = 0; k < 14; k++) { g.fillStyle = shade('#6e4a2a', 0.8 + r() * 0.4); g.fillRect(i * w + r() * w, 0, 1, SIZE); }
            g.fillStyle = '#4a311c'; g.fillRect(i * w, 0, 2, SIZE);
            const cut = Math.floor(r() * SIZE); g.fillRect(i * w, cut, w, 2);
        }
    } },
    { id: 'tiles', name: 'Floor tiles', tile: 2, draw(g, r) {
        g.fillStyle = '#7d8086'; g.fillRect(0, 0, SIZE, SIZE);
        const n = 4, w = SIZE / n;
        for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { g.fillStyle = shade('#d9dadc', 0.9 + r() * 0.12); g.fillRect(x * w + 2, y * w + 2, w - 4, w - 4); }
    } },
    { id: 'concrete', name: 'Concrete', tile: 4, draw(g, r) {
        noise(g, r, '#a3a5a6', 0.12, 2);
        for (let k = 0; k < 140; k++) { g.fillStyle = shade('#7f8183', 0.8 + r() * 0.3); g.fillRect(r() * SIZE, r() * SIZE, 2, 2); }
        g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(0, 0, SIZE, 2); g.fillRect(0, 0, 2, SIZE);
    } },
    { id: 'grass', name: 'Grass', tile: 4, draw(g, r) {
        noise(g, r, '#5e8f45', 0.25, 2);
        for (let k = 0; k < 900; k++) { g.fillStyle = shade('#7fb35a', 0.7 + r() * 0.5); g.fillRect(r() * SIZE, r() * SIZE, 1, 3); }
    } },
    { id: 'sand', name: 'Sand', tile: 4, draw(g, r) { noise(g, r, '#d8c59c', 0.12, 2); } },
    { id: 'metal', name: 'Metal plate', tile: 2, draw(g, r) {
        noise(g, r, '#8792a0', 0.06, 4);
        g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(0, 0, SIZE, 3); g.fillRect(0, 0, 3, SIZE);
        g.fillStyle = 'rgba(255,255,255,0.25)'; g.fillRect(3, 3, SIZE - 3, 2); g.fillRect(3, 3, 2, SIZE - 3);
        g.fillStyle = '#596370';
        for (const [x, y] of [[14, 14], [SIZE - 14, 14], [14, SIZE - 14], [SIZE - 14, SIZE - 14]]) { g.beginPath(); g.arc(x, y, 4, 0, Math.PI * 2); g.fill(); }
    } },
    { id: 'stripes', name: 'Hazard stripes', tile: 1, draw(g) {
        g.fillStyle = '#e8b322'; g.fillRect(0, 0, SIZE, SIZE);
        g.fillStyle = '#222'; g.save(); g.beginPath();
        for (let k = -SIZE; k < SIZE * 2; k += SIZE / 2) { g.moveTo(k, 0); g.lineTo(k + SIZE / 4, 0); g.lineTo(k + SIZE / 4 - SIZE, SIZE); g.lineTo(k - SIZE, SIZE); }
        g.fill(); g.restore();
    } },
];

function canvas(w, h) {
    return typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
}

/** A stored texture as { key-less pack bytes, asset }, from an encoded image { format, data }. */
function packBytes(tex) {
    const bytes = writeEvmap(packEvmap({ meshes: [], materials: [], textures: [tex] }));
    return { bytes, asset: readEvmap(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) };
}

/** A ready-made texture's pack. */
export async function builtinTexturePack(id) {
    const def = BUILTIN_TEXTURES.find((t) => t.id === id);
    if (!def) throw new Error(`no texture ${id}`);
    const c = canvas(SIZE, SIZE);
    def.draw(c.getContext('2d'), rng(id.split('').reduce((s, ch) => s * 31 + ch.charCodeAt(0), 7)));
    const tex = await encodeImage(c, SIZE, true);
    return { ...packBytes(tex), name: def.name, tile: def.tile };
}

/** An image file's pack (scaled to at most 1024 px). */
export async function imageTexturePack(file) {
    const bitmap = await createImageBitmap(file);
    try {
        const tex = await encodeImage(bitmap, 1024, /\.png$/i.test(file.name));
        if (!tex) throw new Error('could not read the image');
        return { ...packBytes(tex), name: file.name.replace(/\.[^.]+$/, ''), tile: 2 };
    } finally { bitmap.close?.(); }
}
