// EV.IO Map Editor — application state, panels and file handling. The document (src/model/document.js)
// is the single source of truth; every edit goes through change(), which records undo history,
// re-renders and autosaves.
import { Viewport } from './editor/viewport.js';
import { newDocument, normaliseDocument, newId, validate, modeReadiness, COLLISION, TEAMS, LAYERS, layerOf, NAV_TAGS } from './model/document.js';
import { buildDropShip } from './model/dropship.js';
import { compileDocument, generateCameraPaths } from './model/compile.js';
import { generateNavNodes, navReport } from './model/navgen.js';
import { buildBlockTriangles, blocksBounds, TERRAIN_GRID, terrainGrid, terrainHeights, resampleHeights } from './model/geometry.js';
import { collect, remapIds, translate, rotateY, mirror, insert, replace, removeSelection, centreOf, toClipboardText, fromClipboardText, libraryItemFrom, placeLibraryItem, repeatSelection } from './model/edit.js';
import { writeEvmap, readEvmap } from './evmap/format.js';
import { evmapToGltfFile } from './evmap/gltf.js';
import { importEvmap } from './model/importer.js';
import { registerAsset, getAsset, docAsset, docBounds, modelBounds, modelAsset, docAssetKeys } from './model/assets.js';
import { loadModelFiles, sceneToPack } from './model/modelimport.js';
import { packEvmap } from './model/packs.js';
import { BUILTIN_TEXTURES, builtinTexturePack, imageTexturePack } from './model/textures.js';
import { fileKey, putFile, getFile, pruneFiles, listLibrary, putLibraryItem, deleteLibraryItem } from './editor/filestore.js';

const STORAGE_KEY = 'evio-map-editor:doc';
const OLD_STORAGE_KEY = 'evmap-forge:doc';   // the editor's earlier name; migrated on load
const $ = (sel) => document.querySelector(sel);

// ------------------------------------------------------------------ pieces
const BLOCK_PIECES = [
    { label: 'Box', shape: 'box', size: { x: 4, y: 4, z: 4 } },
    { label: 'Floor', shape: 'box', size: { x: 8, y: 0.5, z: 8 } },
    { label: 'Wall', shape: 'box', size: { x: 8, y: 4, z: 0.5 } },
    { label: 'Ramp', shape: 'ramp', size: { x: 4, y: 2, z: 6 } },
    { label: 'Stairs', shape: 'stairs', size: { x: 3, y: 3, z: 6 } },
    { label: 'Corner', shape: 'wedge-corner', size: { x: 4, y: 2, z: 4 } },
    { label: 'Pillar', shape: 'cylinder', size: { x: 2, y: 4, z: 2 } },
    { label: 'Platform', shape: 'box', size: { x: 6, y: 0.5, z: 6 } },
    { label: 'Terrain', shape: 'terrain', size: { x: 40, y: 1, z: 40 } },
];
const OBJECT_PIECES = [
    { label: 'Spawn', type: 'playerSpawns', team: 'neutral', color: 'var(--spawn)' },
    { label: 'Team 1', type: 'playerSpawns', team: 'team1', color: '#4f8fff' },
    { label: 'Team 2', type: 'playerSpawns', team: 'team2', color: '#ff8a3d' },
    { label: 'Weapon', type: 'weaponSpawns', color: 'var(--weapon)' },
    { label: 'Teleporter', type: 'teleporters', color: 'var(--teleport)' },
    { label: 'Nav node', type: 'navNodes', color: 'var(--nav)' },
    { label: 'Auto nav', type: 'navAuto', color: 'var(--nav)', instant: true, title: 'Generate bot nav nodes over every walkable floor' },
    { label: 'Camera', type: 'cameraPaths', color: 'var(--camera)', instant: true },
    { label: 'Auto paths', type: 'cameraAuto', color: 'var(--camera)', instant: true, title: 'Generate 6 menu camera paths circling the map' },
    { label: 'BR circle', type: 'brCircle', color: 'var(--teleport)', instant: true },
    { label: 'Flag 1', type: 'flagStands', team: 'team1', color: '#4f8fff', title: 'Capture the flag: team 1\'s flag stand' },
    { label: 'Flag 2', type: 'flagStands', team: 'team2', color: '#ff8a3d', title: 'Capture the flag: team 2\'s flag stand' },
    { label: 'Bomb site', type: 'bombSites', color: '#ff3b8a', title: 'Search and destroy: where attackers plant the bomb' },
    { label: 'Drop ship', type: 'dropShip', color: 'var(--teleport)', instant: true, title: 'Battle royale: add a drop ship (deck, walls, doors, nav and spawns) high above the map' },
];
const svg = (d) => `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
    eye: svg('<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>'),
    eyeOff: svg('<path d="M2 2l12 12M6.6 4.1A6.6 6.6 0 0 1 8 3.5c4.1 0 6.5 4.5 6.5 4.5a11 11 0 0 1-1.9 2.4M9.9 11.9A6 6 0 0 1 8 12.5C3.9 12.5 1.5 8 1.5 8a11 11 0 0 1 2.3-2.8"/>'),
    lock: svg('<rect x="3.5" y="7" width="9" height="6.5" rx="1"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>'),
    unlock: svg('<rect x="3.5" y="7" width="9" height="6.5" rx="1"/><path d="M5.5 7V5a2.5 2.5 0 0 1 4.9-.7"/>'),
};
const KIND_LABEL = { models: 'Map piece', block: 'Block', playerSpawns: 'Player spawn', weaponSpawns: 'Weapon spawn', teleporters: 'Teleporter', navNodes: 'Nav node', flagStands: 'Flag stand', bombSites: 'Bomb site', cameraPaths: 'Camera path', brCircle: 'Battle royale circle' };
const KIND_COLOR = { models: '#8fa3b5', playerSpawns: 'var(--spawn)', weaponSpawns: 'var(--weapon)', teleporters: 'var(--teleport)', navNodes: 'var(--nav)', flagStands: '#4f8fff', bombSites: '#ff3b8a', cameraPaths: 'var(--camera)', brCircle: 'var(--teleport)' };
const LAYER_OPTIONS = [['world', 'Map (always solid)'], ['ship', 'Drop ship (gone once everyone has jumped)'], ['doors', 'Ship doors (solid only before the start)']];
const SITE_LETTER = (i) => String.fromCharCode(65 + (i % 26));
const SHAPE_LABEL = { box: 'Box', ramp: 'Ramp', stairs: 'Stairs', cylinder: 'Cylinder', 'wedge-corner': 'Corner wedge', terrain: 'Terrain' };

// ------------------------------------------------------------------ state
const state = {
    doc: loadAutosave() || newDocument(),
    selection: null,     // the primary (last clicked) item: drives the gizmo and single-item panel
    selected: [],        // everything selected (multi-select), including the primary
    tool: 'select',
    piece: null,
    currentMaterial: 'mat_concrete',
    undo: [],
    redo: [],
    tab: 'inspector',
};

function loadAutosave() {
    try {
        let raw = localStorage.getItem(STORAGE_KEY);
        if (!raw && (raw = localStorage.getItem(OLD_STORAGE_KEY))) {
            localStorage.setItem(STORAGE_KEY, raw);
            localStorage.removeItem(OLD_STORAGE_KEY);
        }
        return raw ? normaliseDocument(JSON.parse(raw)) : null;
    } catch { return null; }
}
function autosave() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.doc)); } catch { /* private mode or quota: ignore */ }
}

function change(fn, { keepRedo = false } = {}) {
    state.undo.push(JSON.stringify(state.doc));
    if (state.undo.length > 150) state.undo.shift();
    if (!keepRedo) state.redo = [];
    fn(state.doc);
    refresh();
}
function undo() {
    if (!state.undo.length) return;
    state.redo.push(JSON.stringify(state.doc));
    state.doc = JSON.parse(state.undo.pop());
    if (state.selection && !findSelected()) state.selection = null;
    refresh();
}
function redo() {
    if (!state.redo.length) return;
    state.undo.push(JSON.stringify(state.doc));
    state.doc = JSON.parse(state.redo.pop());
    if (state.selection && !findSelected()) state.selection = null;
    refresh();
}

function listFor(kind) { return kind === 'block' ? state.doc.blocks : state.doc[kind]; }
function findSelected() {
    const s = state.selection;
    if (!s) return null;
    if (s.kind === 'brCircle') return state.doc.brCircle;
    return (listFor(s.kind) || []).find((x) => x.id === s.id) || null;
}

// ------------------------------------------------------------------ viewport
const viewport = new Viewport($('#viewport'), {
    onSelect(sel, opts) { select(sel, opts); },
    onMarquee(found, { additive }) { selectMany(additive ? mergeSel(state.selected, found) : found); },
    onGroupTransform(list, t) {
        change((doc) => {
            const groups = collect(doc, list);
            if (t.turn) rotateY(groups, t.turn, t.pivot);
            translate(groups, t.delta);
            replace(doc, groups);
        });
    },
    onPlace(pos) { placePiece(pos); },
    onSculpt(id, heights) { change((doc) => { const b = doc.blocks.find((x) => x.id === id); if (b) b.heights = heights; }); },
    onTransform(sel, t) {
        change((doc) => {
            if (sel.kind === 'models') {
                const m = doc.models.find((x) => x.id === sel.id);
                if (!m) return;
                m.position = t.position;
                if (m.matrix) m.matrix.t = [t.position.x, t.position.y, t.position.z];
                if (t.rotation) m.rotation = t.rotation;
                if (t.scale) m.scale = t.scale;
            } else if (sel.kind === 'block') {
                const b = doc.blocks.find((x) => x.id === sel.id);
                if (b) Object.assign(b, { position: t.position, rotation: t.rotation, size: t.size });
            } else if (sel.kind === 'brCircle') {
                doc.brCircle.position = t.delta;
            } else if (sel.kind === 'cameraPaths') {
                const c = doc.cameraPaths.find((x) => x.id === sel.id);
                if (c && t.part) c[t.part].position = t.delta;
            } else {
                const item = (doc[sel.kind] || []).find((x) => x.id === sel.id);
                if (item) item.position = t.delta;
            }
        });
    },
    onHover(p) { $('#hud-coords').textContent = `x ${p.x.toFixed(1)}  y ${p.y.toFixed(1)}  z ${p.z.toFixed(1)}`; },
    onFlyoverEnd() { toast('Camera preview finished'); },
    onFlyover(i, n) { if (n > 1) toast(`Menu loop: camera path ${i + 1} of ${n} · Esc to stop`); },
    onFramingChange(f) { renderFramingBanner(f); },
    onWalkChange(info) { renderWalkHud(info); },
    onWalkEvent(kind) {
        if (kind === 'fell') toast('Fell into the kill zone: back to the spawn');
        else if (kind === 'respawned') toast('Next spawn');
    },
});

const sameSel = (a, b) => a.kind === b.kind && a.id === b.id;
const mergeSel = (a, b) => [...a, ...b.filter((x) => !a.some((y) => sameSel(x, y)))];

// Select one item; with additive (Shift/Ctrl/Cmd-click) add it to, or remove it from, the selection.
function select(sel, { additive = false } = {}) {
    if (additive && sel) {
        const i = state.selected.findIndex((s) => sameSel(s, sel));
        const next = state.selected.slice();
        if (i >= 0) next.splice(i, 1); else next.push({ kind: sel.kind, id: sel.id });
        return selectMany(next);
    }
    state.selected = sel ? [sel] : [];
    state.selection = sel;
    viewport.selectMany(state.selected, sel);
    if (sel) setTab('inspector');
    renderOutliner();
    renderInspector();
}
function selectMany(list) {
    if (list.length <= 1) return select(list[0] || null);
    state.selected = list.slice();
    state.selection = list[list.length - 1];
    viewport.selectMany(state.selected, state.selection);
    setTab('inspector');
    renderOutliner();
    renderInspector();
}
function existsSel(s) {
    if (s.kind === 'brCircle') return !!state.doc.brCircle;
    return !!(listFor(s.kind) || []).find((x) => x.id === s.id);
}
function selectAll() {
    const all = [];
    const add = (kind, items) => items.forEach((it) => { if (!it.hidden && !it.locked) all.push({ kind, id: it.id }); });
    add('block', state.doc.blocks);
    add('models', state.doc.models || []);
    for (const k of ['playerSpawns', 'weaponSpawns', 'teleporters', 'navNodes', 'flagStands', 'bombSites']) add(k, state.doc[k]);
    selectMany(all);
}

// ------------------------------------------------------------------ arrange: copy, rotate, mirror
const CLIP_KEY = 'evio-map-editor:clipboard';
const selectedEditable = () => state.selected.filter((s) => s.kind !== 'brCircle');
function copySelection() {
    const groups = collect(state.doc, selectedEditable());
    const n = Object.values(groups).reduce((s, l) => s + l.length, 0);
    if (!n) return null;
    const text = toClipboardText(groups, state.doc.base?.key ?? null);
    try { localStorage.setItem(CLIP_KEY, text); } catch { /* storage off: system clipboard only */ }
    toast(`Copied ${n} item${n === 1 ? '' : 's'}`);
    return text;
}
function pasteText(text) {
    const baseKey = state.doc.base?.key ?? null;
    let groups = fromClipboardText(text || '', baseKey);
    if (!groups) { try { groups = fromClipboardText(localStorage.getItem(CLIP_KEY) || '', baseKey); } catch { groups = null; } }
    if (!groups) { toast('Nothing to paste: copy something in the editor first'); return; }
    const pasted = remapIds(groups);
    translate(pasted, { x: viewport.grid * 2, y: 0, z: viewport.grid * 2 });
    let sel;
    change((doc) => { sel = insert(doc, pasted); });
    selectMany(sel);
    toast(`Pasted ${sel.length} item${sel.length === 1 ? '' : 's'}`);
}
async function pasteFromButton() {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { /* no permission: use the editor's own copy */ }
    pasteText(text);
}
function copyFromButton() {
    const text = copySelection();
    if (text) navigator.clipboard?.writeText(text).catch(() => {});
}
function duplicateSelected() {
    const groups = collect(state.doc, selectedEditable());
    if (!Object.keys(groups).length) return;
    const copies = remapIds(groups);
    translate(copies, { x: viewport.grid * 2, y: 0, z: viewport.grid * 2 });
    let sel;
    change((doc) => { sel = insert(doc, copies); });
    selectMany(sel);
}
function deleteSelected() {
    if (!state.selected.length) return;
    const list = state.selected.slice();
    change((doc) => removeSelection(doc, list));
    select(null);
}
function rotateSelection(degrees) {
    const list = selectedEditable();
    if (!list.length) return;
    change((doc) => {
        const groups = collect(doc, list);
        rotateY(groups, degrees, centreOf(groups));
        replace(doc, groups);
    });
}
// Mirror copy: across the map's centre line (left↔right = x, front↔back = z), swapping team 1 and
// team 2 spawns, for symmetrical maps. Flip: in place, about the selection's own centre.
function mapCentre() {
    const box = docBounds(state.doc);
    if (!box) return { x: 0, y: 0, z: 0 };
    const { min, max } = box;
    return { x: (min[0] + max[0]) / 2, y: (min[1] + max[1]) / 2, z: (min[2] + max[2]) / 2 };
}
function mirrorCopy(axis) {
    const groups = collect(state.doc, selectedEditable());
    if (!Object.keys(groups).length) return;
    const copies = mirror(remapIds(groups), axis, mapCentre()[axis], { swapTeams: true });
    let sel;
    change((doc) => { sel = insert(doc, copies); });
    selectMany(sel);
    toast(`Mirrored copy across the map's ${axis === 'x' ? 'left-right' : 'front-back'} centre line (teams swapped)`);
}
function flipSelection(axis) {
    const list = selectedEditable();
    if (!list.length) return;
    change((doc) => {
        const groups = collect(doc, list);
        mirror(groups, axis, centreOf(groups)[axis]);
        replace(doc, groups);
    });
}
function setFlag(flag, value, list = selectedEditable()) {
    if (!list.length) return;
    change((doc) => {
        for (const s of list) {
            const item = (s.kind === 'block' ? doc.blocks : doc[s.kind] || []).find((x) => x.id === s.id);
            if (item) { if (value) item[flag] = true; else delete item[flag]; }
        }
    });
    if (value) select(null);
}
function showAll() {
    change((doc) => { for (const k of ['blocks', 'models', 'playerSpawns', 'weaponSpawns', 'teleporters', 'navNodes', 'flagStands', 'bombSites', 'cameraPaths']) for (const it of doc[k] || []) delete it.hidden; });
    toast('Everything is visible again');
}
function arrangeCard() {
    return el('div', { class: 'card' },
        el('strong', {}, 'Arrange'),
        el('div', { class: 'row' },
            el('button', { type: 'button', title: 'Turn 90° to the left ( [ )', onclick: () => rotateSelection(90) }, 'Turn ⟲ 90°'),
            el('button', { type: 'button', title: 'Turn 90° to the right ( ] )', onclick: () => rotateSelection(-90) }, 'Turn ⟳ 90°')),
        el('div', { class: 'row' },
            el('button', { type: 'button', title: "Mirrored copy on the other side of the map's centre line; team 1 and team 2 spawns swap", onclick: () => mirrorCopy('x') }, 'Mirror copy ⇆'),
            el('button', { type: 'button', title: "Mirrored copy across the map's front-back centre line; teams swap", onclick: () => mirrorCopy('z') }, 'Mirror copy ⇅')),
        el('div', { class: 'row' },
            el('button', { type: 'button', title: 'Flip left-right in place', onclick: () => flipSelection('x') }, 'Flip ⇆'),
            el('button', { type: 'button', title: 'Flip front-back in place', onclick: () => flipSelection('z') }, 'Flip ⇅')),
        el('div', { class: 'row' },
            el('button', { type: 'button', title: 'Copy (Ctrl+C)', onclick: copyFromButton }, 'Copy'),
            el('button', { type: 'button', title: 'Paste (Ctrl+V)', onclick: pasteFromButton }, 'Paste'),
            el('button', { type: 'button', title: 'Hide in the editor (H). Hidden pieces are still exported.', onclick: () => setFlag('hidden', true) }, 'Hide'),
            el('button', { type: 'button', title: 'Lock: cannot be clicked or box-selected in the view', onclick: () => setFlag('locked', true) }, 'Lock')),
        repeatFields());
}

// Repeat: copies of the selection in a row (and rows of them): fences, pillars, crates, seats.
function selectionSpan() {
    const groups = collect(state.doc, state.selected.filter((s) => s.kind !== 'brCircle'));
    let lo = Infinity, hi = -Infinity;
    for (const b of groups.blocks || []) {
        const r = Math.max(b.size.x, b.size.z) / 2;
        lo = Math.min(lo, b.position.x - r); hi = Math.max(hi, b.position.x + r);
    }
    for (const m of groups.models || []) {
        const bb = modelBounds(m, modelAsset(state.doc, m));
        if (bb && bb.min) { lo = Math.min(lo, bb.min[0]); hi = Math.max(hi, bb.max[0]); }
    }
    return Number.isFinite(hi - lo) && hi - lo > 0.1 ? Math.round((hi - lo) * 100) / 100 : 4;
}
function repeatFields() {
    if (!state.repeatOpen) return el('button', { type: 'button', title: 'Make copies in a row or a grid', onclick: () => { state.repeat = { count: 4, step: { x: selectionSpan(), y: 0, z: 0 }, rows: 1, rowStep: { x: 0, y: 0, z: 4 } }; state.repeatOpen = true; renderInspector(); } }, 'Repeat…');
    const r = state.repeat;
    const wrap = el('div', { class: 'repeat' },
        el('strong', {}, 'Repeat'),
        numberField('Copies in a row (with the original)', r.count, (v) => { r.count = Math.max(1, Math.min(100, Math.round(v))); }, { step: 1, min: 1, max: 100 }),
        vecField('Each one further by (m)', r.step, (v) => { r.step = v; }),
        numberField('Rows', r.rows, (v) => { r.rows = Math.max(1, Math.min(100, Math.round(v))); }, { step: 1, min: 1, max: 100 }),
        vecField('Each row further by (m)', r.rowStep, (v) => { r.rowStep = v; }),
        el('div', { class: 'row' },
            el('button', { type: 'button', class: 'primary', onclick: () => {
                const total = r.count * r.rows - 1;
                if (total < 1) { toast('Set more than one copy'); return; }
                let made = [];
                change((doc) => { made = repeatSelection(doc, state.selected, r); });
                state.repeatOpen = false;
                selectMany([...state.selected, ...made]);
                toast(`Made ${made.length} cop${made.length === 1 ? 'y' : 'ies'}`);
            } }, 'Make copies'),
            el('button', { type: 'button', onclick: () => { state.repeatOpen = false; renderInspector(); } }, 'Cancel')));
    return wrap;
}
function renderMultiInspector(rootEl) {
    const items = state.selected.map((s) => ({ s, item: s.kind === 'brCircle' ? state.doc.brCircle : (listFor(s.kind) || []).find((x) => x.id === s.id) })).filter((x) => x.item);
    const counts = {};
    for (const { s } of items) counts[s.kind] = (counts[s.kind] || 0) + 1;
    rootEl.append(el('h3', {}, `${items.length} selected`));
    rootEl.append(el('p', { class: 'empty' }, Object.entries(counts).map(([k, n]) => `${n} ${(KIND_LABEL[k] || k).toLowerCase()}${n === 1 ? '' : 's'}`).join(' · ')
        + '. Drag the gizmo to move them together; in Rotate mode they turn around their centre.'));
    const blocks = items.filter((x) => x.s.kind === 'block');
    if (blocks.length) {
        const setAll = (fn) => change((doc) => { for (const { s } of blocks) { const b = doc.blocks.find((x) => x.id === s.id); if (b) fn(b); } });
        const first = blocks[0].item;
        rootEl.append(selectField('Material (all selected blocks)', blocks.every((b) => b.item.materialId === first.materialId) ? first.materialId : '',
            [['', 'Mixed'], ...state.doc.materials.map((m) => [m.id, m.name])], (v) => { if (v) setAll((b) => { b.materialId = v; }); }));
        rootEl.append(selectField('Collision (all selected blocks)', blocks.every((b) => (b.item.collision || 'solid') === (first.collision || 'solid')) ? (first.collision || 'solid') : '', [
            ['', 'Mixed'], [COLLISION.SOLID, 'Solid (visible, collides)'], [COLLISION.VISUAL, 'Decoration (no collision)'], [COLLISION.INVISIBLE, 'Invisible wall'],
        ], (v) => { if (v) setAll((b) => { b.collision = v; }); }));
    }
    rootEl.append(arrangeCard());
    rootEl.append(el('button', { type: 'button', class: 'wide', onclick: saveToLibrary, title: 'Keep the selection in the library, to place it in any map' }, 'Save to library'));
    rootEl.append(el('div', { class: 'row' },
        el('button', { type: 'button', onclick: duplicateSelected }, 'Duplicate'),
        el('button', { type: 'button', class: 'danger', onclick: deleteSelected }, `Delete ${items.length}`)));
}

function placePiece(pos) {
    const p = state.piece;
    if (!p) return;
    let created = null;
    change((doc) => {
        if (p.kind === 'block') {
            const block = { id: newId('blk'), shape: p.shape, position: pos, rotation: { x: 0, y: 0, z: 0 }, size: { ...p.size }, materialId: state.currentMaterial, collision: COLLISION.SOLID, shadows: true };
            if (p.shape === 'stairs') block.steps = 6;
            if (p.shape === 'cylinder') block.segments = 16;
            if (p.shape === 'terrain') { block.grid = TERRAIN_GRID; block.position = { ...pos, y: pos.y + block.size.y / 2 }; }
            doc.blocks.push(block);
            created = { kind: 'block', id: block.id };
        } else if (p.type === 'playerSpawns') {
            const s = { id: newId('spawn'), position: pos, yaw: 0, team: p.team };
            doc.playerSpawns.push(s);
            created = { kind: 'playerSpawns', id: s.id };
        } else if (p.type === 'weaponSpawns') {
            const w = { id: newId('wpn'), position: pos };
            doc.weaponSpawns.push(w);
            created = { kind: 'weaponSpawns', id: w.id };
        } else if (p.type === 'teleporters') {
            const t = { id: newId('tp'), position: pos, yaw: 0, radius: 1.5, destinations: [] };
            // Placing right after selecting an unpaired teleporter pairs the two, both ways.
            const prev = state.selection?.kind === 'teleporters' ? doc.teleporters.find((x) => x.id === state.selection.id) : null;
            if (prev && !prev.destinations.length) { prev.destinations.push(t.id); t.destinations.push(prev.id); }
            doc.teleporters.push(t);
            created = { kind: 'teleporters', id: t.id };
        } else if (p.type === 'flagStands') {
            const f = { id: newId('flag'), position: pos, team: p.team };
            doc.flagStands.push(f);
            created = { kind: 'flagStands', id: f.id };
        } else if (p.type === 'bombSites') {
            const b = { id: newId('bomb'), position: pos, radius: 1 };
            doc.bombSites.push(b);
            created = { kind: 'bombSites', id: b.id };
        } else if (p.type === 'navNodes') {
            const n = { id: newId('nav'), position: pos, links: [] };
            const prev = state.selection?.kind === 'navNodes' ? doc.navNodes.find((x) => x.id === state.selection.id) : null;
            if (prev && $('#chain-nav').checked) prev.links.push(n.id);
            doc.navNodes.push(n);
            created = { kind: 'navNodes', id: n.id };
        }
    });
    // Stay in place mode, but select what was just placed so chaining (nav, teleporters) works.
    state.selection = created;
    state.selected = created ? [created] : [];
    viewport.selectMany(state.selected, created);
    renderOutliner();
    renderInspector();
}

// ------------------------------------------------------------------ camera paths
// New path, in two framed shots: fly to the start shot and press Enter, then to the end shot.
function addCameraPath() {
    setTool('select');
    viewport.startFraming(null, {
        label: 'New camera path · 1 of 2 · frame the START shot',
        onSave: (start) => viewport.startFraming(start, {
            label: 'New camera path · 2 of 2 · frame the END shot',
            onSave: (end) => {
                let id;
                change((doc) => { id = newId('cam'); doc.cameraPaths.push({ id, start, end, seconds: 25 }); });
                select({ kind: 'cameraPaths', id });
                toast('Camera path added');
            },
            onCancel: () => toast('New camera path cancelled'),
        }),
        onCancel: () => toast('New camera path cancelled'),
    });
}

function frameShot(id, key) {
    const c = state.doc.cameraPaths.find((x) => x.id === id);
    if (!c) return;
    const i = state.doc.cameraPaths.indexOf(c);
    viewport.startFraming(c[key], {
        label: `Camera path ${i + 1} · frame the ${key.toUpperCase()} shot`,
        onSave: (pose) => {
            change((doc) => { const t = doc.cameraPaths.find((x) => x.id === id); if (t) t[key] = pose; });
            toast(`${key === 'start' ? 'Start' : 'End'} shot saved`);
        },
    });
}

function generatePaths() {
    if (state.doc.cameraPaths.length && !confirm(`Replace your ${state.doc.cameraPaths.length} camera path(s) with 6 new ones circling the map?`)) return;
    let paths;
    change((doc) => { paths = generateCameraPaths(doc, newId); doc.cameraPaths = paths; });
    select({ kind: 'cameraPaths', id: paths[0].id });
    toast('6 camera paths circle the map · press Play menu loop to watch');
}

function playMenuLoop() {
    if (!state.doc.cameraPaths.length) { toast('No camera paths yet'); return; }
    viewport.playFlyover(state.doc.cameraPaths);
}

// ------------------------------------------------------------------ walk test
// Start at the selected player spawn, else the spawn nearest the middle of the view, else drop in
// from the camera. R cycles through the spawns; falling into the kill zone returns to the last one.
function startWalkTest() {
    const doc = state.doc;
    if (!doc.blocks.some((b) => b.collision !== 'visual') && !(doc.models || []).some((m) => m.collide && modelAsset(doc, m))) { toast('Nothing to walk on yet: add a solid block first'); return; }
    const spawns = doc.playerSpawns.map((s) => ({ position: { ...s.position }, yaw: s.yaw || 0 }));
    let idx = state.selection?.kind === 'playerSpawns' ? doc.playerSpawns.findIndex((s) => s.id === state.selection.id) : -1;
    if (idx < 0 && spawns.length) {
        const t = viewport.orbit.target;
        let best = Infinity;
        spawns.forEach((s, i) => { const d = (s.position.x - t.x) ** 2 + (s.position.y - t.y) ** 2 + (s.position.z - t.z) ** 2; if (d < best) { best = d; idx = i; } });
    }
    const start = idx >= 0 ? { ...spawns[idx], spawnIndex: idx } : { position: viewport.viewPose().position, yaw: viewport.viewPose().yaw };
    viewport.startWalk(doc, start, { spawns });
}
function renderWalkHud(info) {
    const hud = $('#walk-hud');
    document.querySelector('.viewport-wrap').classList.toggle('walking', !!info);
    if (!info) { hud.hidden = true; return; }
    hud.hidden = false;
    $('#walk-spawn').textContent = info.spawn ? `spawn ${info.spawn}` : '';
    const speed = $('#walk-speed');
    speed.textContent = `${info.speed.toFixed(1)} m/s`;
    speed.classList.toggle('sprint', info.sprinting);
    $('#walk-jumps').textContent = String(info.jumpsLeft);
    $('#walk-height').textContent = `${info.height.toFixed(1)} m`;
    $('#walk-paused').hidden = !info.paused;
}

function renderFramingBanner(f) {
    const b = $('#frame-banner');
    if (!f) { b.hidden = true; return; }
    b.hidden = false;
    $('#frame-label').textContent = f.label || 'Framing a camera shot';
    $('#frame-speed').textContent = `${Math.round(f.speed)} m/s`;
}

function addInstantPiece(p) {
    if (p.type === 'cameraPaths') {
        addCameraPath();
    } else if (p.type === 'cameraAuto') {
        generatePaths();
    } else if (p.type === 'navAuto') {
        openNavDialog();
    } else if (p.type === 'dropShip') {
        addDropShip();
    } else if (p.type === 'brCircle') {
        if (state.doc.brCircle) { select({ kind: 'brCircle', id: 'brCircle' }); return; }
        const xs = state.doc.blocks.map((b) => b.position);
        const cx = xs.reduce((s, q) => s + q.x, 0) / (xs.length || 1), cz = xs.reduce((s, q) => s + q.z, 0) / (xs.length || 1);
        change((doc) => { doc.brCircle = { position: { x: round(cx), y: 0, z: round(cz) }, radius: 60 }; });
        select({ kind: 'brCircle', id: 'brCircle' });
    }
}

// Battle royale: a drop ship above the map (src/model/dropship.js), and a zone circle if none.
function addDropShip() {
    const has = state.doc.navNodes.some((n) => n.layer === 'Bot Party');
    if (has && !confirm('This map already has a drop ship (Bot Party nav nodes). Add another one?')) return;
    let ship;
    change((doc) => {
        ship = buildDropShip(doc);
        doc.blocks.push(...ship.blocks);
        doc.navNodes.push(...ship.navNodes);
        doc.playerSpawns.push(...ship.playerSpawns);
        if (!doc.brCircle) doc.brCircle = { position: { x: ship.centre.x, y: 0, z: ship.centre.z }, radius: 200 };
    });
    selectMany(ship.blocks.map((b) => ({ kind: 'block', id: b.id })));
    viewport.frameSelection();
    toast(`Drop ship added at y ${ship.deckY}: ${ship.playerSpawns.length} spawns on its deck · in battle royale everyone starts at a spawn`, 6000);
}

function setTool(tool, piece = null) {
    state.tool = tool;
    state.piece = piece;
    document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
    document.querySelectorAll('.piece').forEach((b) => b.classList.toggle('active', !!piece && b.dataset.key === piece.key));
    viewport.setTool(tool, piece);
    $('#hud-mode').textContent = tool === 'place' ? `Place · ${piece?.label || ''}` : tool === 'sculpt' ? 'Sculpt' : 'Select';
    $('#hud-hint').textContent = tool === 'place'
        ? 'Left-click a surface to place · Esc to stop placing · Right-drag to orbit'
        : tool === 'sculpt'
            ? 'Hold the left button on a terrain block to raise · Shift lowers · Esc to stop · Right-drag to look'
            : 'Left-click to select · W move · E rotate · R resize · Right-drag to look (hold + WASD to fly) · Double-click to go there · ? for help';
    $('#sculpt-panel').hidden = tool !== 'sculpt';
    if (tool === 'sculpt' && !state.doc.blocks.some((b) => b.shape === 'terrain')) toast('Place a Terrain block first (Blocks → Terrain), then sculpt it');
}

// ------------------------------------------------------------------ rendering panels
function refresh() {
    ensureBase(state.doc);
    viewport.sync(state.doc);
    state.selected = state.selected.filter(existsSel);
    if (state.selection && !existsSel(state.selection)) state.selection = state.selected[state.selected.length - 1] || null;
    viewport.selectMany(state.selected, state.selection);
    $('#map-name').value = state.doc.name;
    $('#btn-undo').disabled = !state.undo.length;
    $('#btn-redo').disabled = !state.redo.length;
    renderOutliner();
    renderInspector();
    renderMaterials();
    renderEnvironment();
    renderChecklist();
    autosave();
}

function itemName(kind, item, index) {
    if (kind === 'models') return item.name || `Map piece ${index + 1}`;
    if (kind === 'block') return `${SHAPE_LABEL[item.shape] || 'Block'} ${index + 1}`;
    if (kind === 'playerSpawns') return `${item.team === 'team1' ? 'Team 1 spawn' : item.team === 'team2' ? 'Team 2 spawn' : 'Spawn'} ${index + 1}`;
    if (kind === 'flagStands') return `${item.team === 'team2' ? 'Team 2' : 'Team 1'} flag stand`;
    if (kind === 'bombSites') return `Bomb site ${SITE_LETTER(index)}`;
    if (kind === 'navNodes' && item.layer) return `Nav node ${index + 1} (${item.layer})`;
    return `${KIND_LABEL[kind]} ${index + 1}`;
}

function renderOutliner() {
    const ul = $('#outliner');
    ul.textContent = '';
    const doc = state.doc;
    let total = 0;
    const entry = (kind, item, index) => {
        total++;
        const li = document.createElement('li');
        const dot = document.createElement('span');
        dot.className = 'dot';
        if (kind === 'block') {
            const mat = doc.materials.find((m) => m.id === item.materialId);
            dot.style.background = item.collision === COLLISION.INVISIBLE ? 'transparent' : (mat?.color || '#888');
            if (item.collision === COLLISION.INVISIBLE) dot.style.border = '1px dashed var(--teleport)';
        } else dot.style.background = KIND_COLOR[kind];
        const label = document.createElement('span');
        label.className = 'name';
        label.textContent = itemName(kind, item, index);
        li.append(dot, label);
        if (kind !== 'brCircle') {
            const toggle = (flag, onIcon, offIcon, tipOn, tipOff) => {
                const on = !!item[flag];
                const b = el('button', { type: 'button', class: `icon-btn${on ? ' on' : ''}`, title: on ? tipOn : tipOff, 'aria-pressed': on ? 'true' : 'false' });
                b.innerHTML = on ? onIcon : offIcon;
                b.addEventListener('click', (e) => { e.stopPropagation(); setFlag(flag, !on, [{ kind, id: item.id }]); });
                return b;
            };
            li.append(
                toggle('hidden', ICONS.eyeOff, ICONS.eye, 'Hidden in the editor (still exported) · click to show', 'Hide in the editor'),
                toggle('locked', ICONS.lock, ICONS.unlock, 'Locked · click to unlock', 'Lock (no clicking or box-selecting in the view)'));
        }
        if (item.hidden) li.classList.add('is-hidden');
        if (state.selected.some((s) => s.kind === kind && s.id === item.id)) li.classList.add('selected');
        li.addEventListener('click', (e) => {
            const additive = e.shiftKey || e.ctrlKey || e.metaKey;
            select({ kind, id: item.id }, { additive });
            if (!additive) viewport.frameSelection();
        });
        ul.appendChild(li);
    };
    // One folding group per kind, with a count; "Find in scene" filters by name and opens the
    // groups that match. Big groups (nav nodes, an opened map's pieces) start folded.
    const query = ($('#scene-search')?.value || '').trim().toLowerCase();
    const groups = [
        ['playerSpawns', 'Spawns', doc.playerSpawns], ['weaponSpawns', 'Weapon spawns', doc.weaponSpawns],
        ['teleporters', 'Teleporters', doc.teleporters], ['flagStands', 'Flag stands', doc.flagStands],
        ['bombSites', 'Bomb sites', doc.bombSites], ['brCircle', 'Battle royale circle', doc.brCircle ? [{ id: 'brCircle' }] : []],
        ['navNodes', 'Nav nodes', doc.navNodes], ['cameraPaths', 'Camera paths', doc.cameraPaths],
        ['block', 'Blocks', doc.blocks], ['models', 'Map pieces', doc.models || []],
    ];
    state.groupsOpen ||= {};
    for (const [kind, label, items] of groups) {
        if (!items.length) continue;
        const rows = items.map((it, i) => [it, i]).filter(([it, i]) => !query || itemName(kind, it, i).toLowerCase().includes(query));
        if (query && !rows.length) continue;
        const hasSel = state.selected.some((s) => s.kind === kind);
        const open = query ? true : (state.groupsOpen[kind] ?? (hasSel || items.length <= (kind === 'models' ? 40 : 30)));
        const head = el('li', { class: 'group-head', title: open ? 'Click to fold' : 'Click to show' },
            el('span', { class: 'caret' }, open ? '▾' : '▸'), el('span', { class: 'name' }, `${label} (${query ? rows.length + ' of ' : ''}${items.length})`));
        head.addEventListener('click', () => { state.groupsOpen[kind] = !open; renderOutliner(); });
        ul.appendChild(head);
        if (open) rows.forEach(([it, i]) => entry(kind, it, i));
        else total += items.length;
    }
    if (query && !ul.children.length) ul.append(el('li', { class: 'empty-row' }, 'Nothing matches.'));
    $('#scene-count').textContent = total;
}

// ---- small form builders
function el(tag, attrs = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') e.className = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children) if (c !== null && c !== undefined) e.append(c);
    return e;
}
let fieldSeq = 0;
function numberField(label, value, onCommit, { step = 0.1, min, max } = {}) {
    const id = `f${fieldSeq++}`;
    const input = el('input', { type: 'number', id, step, min, max, value: fmt(value) });
    input.addEventListener('change', () => { const v = parseFloat(input.value); if (Number.isFinite(v)) onCommit(v); });
    return el('label', { class: 'field', for: id }, el('span', {}, label), input);
}
function vecField(label, v, onCommit, step = 0.25) {
    const box = el('div', { class: 'vec' });
    for (const axis of ['x', 'y', 'z']) {
        const input = el('input', { type: 'number', step, value: fmt(v[axis]), 'aria-label': `${label} ${axis}` });
        input.addEventListener('change', () => { const n = parseFloat(input.value); if (Number.isFinite(n)) onCommit({ ...v, [axis]: n }); });
        box.append(el('label', {}, axis, input));
    }
    return el('div', { class: 'field' }, el('span', { class: 'field-label' }, label), box);
}
function selectField(label, value, options, onCommit) {
    const id = `f${fieldSeq++}`;
    const sel = el('select', { id });
    for (const [v, text] of options) sel.append(el('option', { value: v, selected: v === value }, text));
    sel.addEventListener('change', () => onCommit(sel.value));
    return el('label', { class: 'field', for: id }, el('span', {}, label), sel);
}
function textField(label, value, onCommit) {
    const id = `f${fieldSeq++}`;
    const input = el('input', { type: 'text', id, value, spellcheck: 'false' });
    input.addEventListener('change', () => onCommit(input.value.trim()));
    return el('label', { class: 'field', for: id }, el('span', {}, label), input);
}
const roundVec = (v) => ({ x: round(v.x), y: round(v.y), z: round(v.z) });
function checkField(label, value, onCommit) {
    const input = el('input', { type: 'checkbox', checked: !!value });
    input.addEventListener('change', () => onCommit(input.checked));
    return el('label', { class: 'check' }, input, label);
}
function colorField(label, value, onCommit) {
    const id = `f${fieldSeq++}`;
    const input = el('input', { type: 'color', id, value });
    input.addEventListener('change', () => onCommit(input.value));
    return el('label', { class: 'field inline', for: id }, el('span', {}, label), input);
}
const fmt = (v) => (Math.round((v ?? 0) * 1000) / 1000).toString();
const round = (v) => Math.round(v * 1000) / 1000;

function editSelected(fn) {
    const sel = state.selection;
    change((doc) => {
        const item = sel.kind === 'brCircle' ? doc.brCircle : (sel.kind === 'block' ? doc.blocks : doc[sel.kind]).find((x) => x.id === sel.id);
        if (item) fn(item, doc);
    });
}

function renderInspector() {
    const root = $('#inspector');
    root.textContent = '';
    if (state.selected.length > 1) return renderMultiInspector(root);
    const item = findSelected();
    if (!item) {
        root.append(el('p', { class: 'empty' }, 'Nothing selected. Pick a piece on the left and click in the view to place it, or click something to edit it.'));
        root.append(el('div', { class: 'card' },
            el('h3', {}, 'Shortcuts'),
            el('div', { class: 'stat-grid' },
                el('dt', {}, 'Select / place'), el('dd', {}, 'V / B'),
                el('dt', {}, 'Move / rotate / resize'), el('dd', {}, 'W / E / R'),
                el('dt', {}, 'Add to selection'), el('dd', {}, 'Shift+click / drag a box'),
                el('dt', {}, 'Select all'), el('dd', {}, 'Ctrl+A'),
                el('dt', {}, 'Copy / paste / cut'), el('dd', {}, 'Ctrl+C / V / X'),
                el('dt', {}, 'Duplicate'), el('dd', {}, 'Ctrl+D'),
                el('dt', {}, 'Turn 90°'), el('dd', {}, '[ / ]'),
                el('dt', {}, 'Hide / show all'), el('dd', {}, 'H / Shift+H'),
                el('dt', {}, 'Look around'), el('dd', {}, 'Right-drag'),
                el('dt', {}, 'Fly'), el('dd', {}, 'Right mouse + WASD, Q/E'),
                el('dt', {}, 'Go to a spot'), el('dd', {}, 'Double-click'),
                el('dt', {}, 'Views'), el('dd', {}, '1-4 / Home'),
                el('dt', {}, 'Move the view'), el('dd', {}, 'Arrows, Space up, Shift down'),
                el('dt', {}, 'Delete'), el('dd', {}, 'Del'),
                el('dt', {}, 'Frame selection'), el('dd', {}, 'F'),
                el('dt', {}, 'Walk test'), el('dd', {}, 'P'),
                el('dt', {}, 'Undo / redo'), el('dd', {}, 'Ctrl+Z / Ctrl+Y'),
                el('dt', {}, 'All controls'), el('dd', {}, '?'))));
        return;
    }
    const kind = state.selection.kind;
    const index = kind === 'brCircle' ? 0 : listFor(kind).indexOf(item);
    root.append(el('h3', {}, el('span', { class: 'dot' }), itemName(kind, item, index)));

    if (kind === 'models') {
        root.append(textField('Name', item.name || '', (v) => editSelected((m) => { m.name = v.slice(0, 120); })));
        root.append(vecField('Position', item.position, (v) => editSelected((m) => { m.position = v; if (m.matrix) m.matrix.t = [v.x, v.y, v.z]; })));
        if (item.matrix) {
            root.append(el('p', { class: 'empty' }, 'This piece is skewed (a stretch under a turned parent in the original map), so it can be moved, turned 90° and mirrored but not rotated or resized freely.'));
        } else {
            root.append(vecField('Rotation (degrees)', roundVec(item.rotation), (v) => editSelected((m) => { m.rotation = v; }), 15));
            root.append(vecField('Scale', roundVec(item.scale), (v) => editSelected((m) => { m.scale = v; }), 0.1));
        }
        root.append(checkField('Drawn', item.render, (v) => editSelected((m) => { m.render = v; })));
        if (item.asset) {
            // Imported models: collide with the exact shape, with a simple shell (official maps pair
            // detailed visuals with simple collision), or not at all.
            const mode = !item.collide ? 'none' : (item.collisionMode || 'full');
            const opts = [['full', 'Detailed (exact shape)'], ...(item.proxy !== undefined ? [['simple', 'Simple (fast boxes around it)']] : []), ['none', 'None (decoration)']];
            root.append(selectField('Collision', mode, opts, (v) => editSelected((m) => { m.collide = v !== 'none'; m.collisionMode = v === 'none' ? (m.collisionMode || 'full') : v; })));
        } else {
            root.append(checkField('Players collide with it', item.collide, (v) => editSelected((m) => { m.collide = v; if (v && !((m.collisionLayer ?? 1) & 13)) m.collisionLayer = 1; })));
        }
        if (item.collide) root.append(selectField('Collision layer', layerOf(item.collisionLayer ?? 1), LAYER_OPTIONS, (v) => editSelected((m) => { m.collisionLayer = LAYERS[v]; })));
        if (item.render) root.append(checkField('Casts shadows', item.shadows, (v) => editSelected((m) => { m.shadows = v; })));
        const asset = modelAsset(state.doc, item);
        const mesh = asset && asset.meshes[item.mesh];
        const tris = mesh ? mesh.submeshes.reduce((s, sm) => s + sm.indexBuffer.length / 3, 0) : 0;
        const twins = (state.doc.models || []).filter((m) => m.mesh === item.mesh && (m.asset || null) === (item.asset || null)).length;
        const from = item.asset ? (item.source || 'an imported model') : (state.doc.base?.file || 'the opened map');
        root.append(el('p', { class: 'empty' }, `${asset ? tris.toLocaleString() + ' triangles' : 'Not loaded in this browser'}${twins > 1 ? ` · the same shape is used ${twins} times` : ''}${item.collide && !((item.collisionLayer ?? 1) & 9) ? ' · its collision layer only stops bullets and other objects, not players' : ''}. From ${from}.`));
    } else if (kind === 'block') {
        root.append(selectField('Shape', item.shape, Object.entries(SHAPE_LABEL), (v) => editSelected((b) => { b.shape = v; if (v === 'stairs') b.steps ??= 6; if (v === 'cylinder') b.segments ??= 16; })));
        root.append(vecField('Position (centre)', item.position, (v) => editSelected((b) => { b.position = v; })));
        root.append(vecField('Size', item.size, (v) => editSelected((b) => { b.size = { x: Math.max(0.05, v.x), y: Math.max(0.05, v.y), z: Math.max(0.05, v.z) }; })));
        root.append(vecField('Rotation (degrees)', item.rotation, (v) => editSelected((b) => { b.rotation = v; }), 15));
        root.append(el('div', { class: 'row' },
            el('button', { type: 'button', onclick: () => editSelected((b) => { b.rotation = { ...b.rotation, y: ((b.rotation.y || 0) + 90) % 360 }; }) }, 'Turn 90°'),
            el('button', { type: 'button', onclick: () => editSelected((b) => { b.rotation = { x: 0, y: 0, z: 0 }; }) }, 'Reset rotation')));
        if (item.shape === 'stairs') root.append(numberField('Steps', item.steps ?? 6, (v) => editSelected((b) => { b.steps = Math.max(1, Math.min(64, Math.round(v))); }), { step: 1, min: 1, max: 64 }));
        if (item.shape === 'cylinder') root.append(numberField('Sides', item.segments ?? 16, (v) => editSelected((b) => { b.segments = Math.max(6, Math.min(48, Math.round(v))); }), { step: 1, min: 6, max: 48 }));
        if (item.shape === 'terrain') {
            const n = terrainGrid(item);
            root.append(selectField('Detail (grid cells a side)', String(n), [16, 24, 32, 48, 64, 96].map((g) => [String(g), `${g} × ${g}${g === n ? '' : ` (${(item.size.x / g).toFixed(1)} m cells)`}`]),
                (v) => editSelected((b) => { const m = parseInt(v, 10); b.heights = resampleHeights(terrainHeights(b), terrainGrid(b), m); b.grid = m; })));
            root.append(el('div', { class: 'row' },
                el('button', { type: 'button', class: 'primary', onclick: () => setTool('sculpt') }, 'Sculpt it'),
                el('button', { type: 'button', onclick: () => { if (confirm('Flatten the whole terrain?')) editSelected((b) => { delete b.heights; }); } }, 'Flatten all')));
            root.append(el('p', { class: 'empty' }, 'Hills, valleys and slopes for outdoor maps, like the official maps\' ground. Size changes the area; the slab\'s height (Size y) is how deep it goes below the surface.'));
        }
        root.append(selectField('Material', item.materialId, state.doc.materials.map((m) => [m.id, m.name]), (v) => { state.currentMaterial = v; editSelected((b) => { b.materialId = v; }); }));
        root.append(selectField('Collision', item.collision || COLLISION.SOLID, [
            [COLLISION.SOLID, 'Solid (visible, collides)'],
            [COLLISION.VISUAL, 'Decoration (visible, no collision)'],
            [COLLISION.INVISIBLE, 'Invisible wall (collides, not drawn)'],
        ], (v) => editSelected((b) => { b.collision = v; })));
        if (item.collision !== COLLISION.VISUAL) root.append(selectField('Collision layer', item.layer || 'world', LAYER_OPTIONS, (v) => editSelected((b) => { if (v === 'world') delete b.layer; else b.layer = v; })));
        if (item.collision !== COLLISION.INVISIBLE) root.append(checkField('Casts and receives shadows', item.shadows !== false, (v) => editSelected((b) => { b.shadows = v; })));
        const tris = buildBlockTriangles(item).positions.length / 9;
        root.append(el('p', { class: 'empty' }, `${tris} triangles`));
    } else if (kind === 'playerSpawns') {
        root.append(vecField('Position (feet)', item.position, (v) => editSelected((s) => { s.position = v; })));
        root.append(numberField('Facing (degrees)', item.yaw ?? 0, (v) => editSelected((s) => { s.yaw = ((v % 360) + 360) % 360; }), { step: 15 }));
        root.append(selectField('Team', item.team || 'neutral', [['neutral', 'Everyone (free-for-all)'], ['team1', 'Team 1'], ['team2', 'Team 2']], (v) => editSelected((s) => { s.team = v; })));
    } else if (kind === 'weaponSpawns') {
        root.append(vecField('Position', item.position, (v) => editSelected((s) => { s.position = v; })));
        root.append(el('p', { class: 'empty' }, 'The game picks which weapon appears here and when.'));
    } else if (kind === 'teleporters') {
        root.append(vecField('Position', item.position, (v) => editSelected((s) => { s.position = v; })));
        root.append(numberField('Exit facing (degrees)', item.yaw ?? 0, (v) => editSelected((s) => { s.yaw = ((v % 360) + 360) % 360; }), { step: 15 }));
        root.append(numberField('Trigger radius (m)', item.radius ?? 1.5, (v) => editSelected((s) => { s.radius = Math.max(0.3, v); }), { step: 0.25, min: 0.3 }));
        root.append(linkEditor('Sends players to', item.destinations || [], state.doc.teleporters.filter((t) => t.id !== item.id), 'teleporters',
            (ids) => editSelected((s) => { s.destinations = ids; })));
        root.append(el('p', { class: 'empty' }, 'Tip: select a teleporter, then place a new one: the two are linked both ways.'));
    } else if (kind === 'navNodes') {
        root.append(vecField('Position', item.position, (v) => editSelected((s) => { s.position = v; })));
        root.append(linkEditor('Connected to', item.links || [], state.doc.navNodes.filter((n) => n.id !== item.id), 'navNodes',
            (ids) => editSelected((s) => { s.links = ids; })));
        root.append(selectField('Tag', item.layer || '', NAV_TAGS.map((t) => [t, t || 'None']), (v) => editSelected((s) => { if (v) s.layer = v; else delete s.layer; })));
        root.append(el('p', { class: 'empty' }, 'Battle royale: Bot Party marks the drop ship deck (the ship centre is their average), Bot Exits its doors, where bots jump out.'));
        root.append(el('p', { class: 'empty' }, 'Links work both ways in game. With “Link new nav nodes” on, each node you place connects to the selected one.'));
    } else if (kind === 'cameraPaths') {
        const part = state.selection.part;
        const pose = (label, key) => el('div', { class: 'card', style: part === key ? 'border-color: var(--accent)' : '' },
            el('div', { class: 'card-head' }, el('strong', {}, `${label} shot`),
                el('button', { type: 'button', title: 'Look through this camera and fly it into place (Enter saves)', onclick: () => frameShot(item.id, key) }, 'Frame shot'),
                el('button', { type: 'button', title: 'Move this camera with the gizmo', onclick: () => select({ kind: 'cameraPaths', id: item.id, part: key }) }, 'Move')),
            vecField('Position', item[key].position, (v) => editSelected((c) => { c[key].position = v; })),
            el('div', { class: 'row' },
                numberField('Yaw', item[key].yaw, (v) => editSelected((c) => { c[key].yaw = v; }), { step: 5 }),
                numberField('Pitch', item[key].pitch, (v) => editSelected((c) => { c[key].pitch = Math.max(-89, Math.min(89, v)); }), { step: 5 })));
        root.append(pose('Start', 'start'), pose('End', 'end'));
        root.append(numberField('Duration (seconds)', item.seconds ?? 25, (v) => editSelected((c) => { c.seconds = Math.max(1, v); }), { step: 1, min: 1 }));
        root.append(el('div', { class: 'row' },
            el('button', { type: 'button', onclick: () => viewport.playFlyover(item) }, 'Preview this path'),
            el('button', { type: 'button', onclick: playMenuLoop }, 'Play menu loop')));
        const total = state.doc.cameraPaths.reduce((s, c) => s + (c.seconds || 25), 0);
        root.append(el('p', { class: 'empty' }, `The menu camera plays each path in turn before a match (${state.doc.cameraPaths.length} paths, ${total} s loop). Most maps have about six. Frame shot: right-drag to look, WASD to move, Q/E down/up, Shift faster, scroll for speed, Enter to save.`));
        root.append(el('button', { type: 'button', onclick: generatePaths }, 'Generate 6 paths around the map'));
    } else if (kind === 'flagStands') {
        root.append(vecField('Position', item.position, (v) => editSelected((s) => { s.position = v; })));
        root.append(selectField('Team', item.team || 'team1', [['team1', 'Team 1'], ['team2', 'Team 2']], (v) => editSelected((s) => { s.team = v; })));
        root.append(el('p', { class: 'empty' }, 'Capture the flag: each team\'s flag starts here, and a team scores by bringing the enemy flag to its own stand. One stand per team.'));
    } else if (kind === 'bombSites') {
        root.append(vecField('Position', item.position, (v) => editSelected((s) => { s.position = v; })));
        root.append(numberField('Marker radius (m)', item.radius ?? 1, (v) => editSelected((s) => { s.radius = Math.max(0.5, v); }), { step: 0.5, min: 0.5 }));
        root.append(el('p', { class: 'empty' }, 'Search and destroy: attackers plant the bomb within 16 m of a site (the game\'s own distance; the radius is only the marker).'));
    } else if (kind === 'brCircle') {
        root.append(vecField('Centre', item.position, (v) => editSelected((c) => { c.position = v; })));
        root.append(numberField('Radius (m)', item.radius, (v) => editSelected((c) => { c.radius = Math.max(5, v); }), { step: 5, min: 5 }));
        root.append(el('p', { class: 'empty' }, 'Battle royale only: the safe zone starts this big and shrinks towards its centre. Match the map size; set y to the average ground height.'));
    }

    if (kind !== 'brCircle') root.append(arrangeCard());
    if (kind !== 'brCircle' && kind !== 'cameraPaths') root.append(el('button', { type: 'button', class: 'wide', onclick: saveToLibrary, title: 'Keep it in the library, to place it in any map' }, 'Save to library'));
    root.append(el('div', { class: 'row' },
        kind !== 'brCircle' ? el('button', { type: 'button', onclick: duplicateSelected }, 'Duplicate') : null,
        el('button', { type: 'button', class: 'danger', onclick: deleteSelected }, 'Delete')));
}

function linkEditor(label, ids, candidates, kind, onCommit) {
    const all = listFor(kind);
    const nameOf = (id) => { const i = all.findIndex((x) => x.id === id); return i < 0 ? null : itemName(kind, all[i], i); };
    const chips = el('div', { class: 'links' });
    for (const id of ids) {
        const name = nameOf(id);
        if (!name) continue;
        chips.append(el('span', { class: 'chip' }, name, el('button', { type: 'button', 'aria-label': `Remove ${name}`, onclick: () => onCommit(ids.filter((x) => x !== id)) }, '×')));
    }
    if (!ids.length) chips.append(el('span', { class: 'empty' }, 'None yet'));
    const add = el('select', { 'aria-label': `Add to ${label}` });
    add.append(el('option', { value: '' }, 'Add…'));
    for (const c of candidates) if (!ids.includes(c.id)) add.append(el('option', { value: c.id }, nameOf(c.id)));
    add.addEventListener('change', () => { if (add.value) onCommit([...ids, add.value]); });
    return el('div', { class: 'field' }, el('span', { class: 'field-label' }, label), chips, add);
}

const listForDoc = (doc, kind) => (kind === 'block' ? doc.blocks : doc[kind]);

function renderMaterials() {
    const root = $('#materials');
    root.textContent = '';
    root.append(el('p', { class: 'empty' }, 'New blocks use the highlighted material. Fewer materials keep the map fast (ev.io maps average about two per object).'));
    for (const m of state.doc.materials) {
        const count = state.doc.blocks.filter((b) => b.materialId === m.id).length;
        const name = el('input', { type: 'text', value: m.name, 'aria-label': 'Material name' });
        name.addEventListener('change', () => change((doc) => { doc.materials.find((x) => x.id === m.id).name = name.value || 'Material'; }));
        const color = el('input', { type: 'color', value: m.color, 'aria-label': `${m.name} colour` });
        color.addEventListener('change', () => change((doc) => { doc.materials.find((x) => x.id === m.id).color = color.value; }));
        const card = el('div', { class: 'card', style: state.currentMaterial === m.id ? 'border-color: var(--accent)' : '' },
            el('div', { class: 'card-head' }, color, name),
            el('div', { class: 'row' },
                numberField('Roughness', m.roughness ?? 0.5, (v) => change((doc) => { doc.materials.find((x) => x.id === m.id).roughness = clamp01(v); }), { step: 0.05, min: 0, max: 1 }),
                numberField('Opacity', m.opacity ?? 1, (v) => change((doc) => { doc.materials.find((x) => x.id === m.id).opacity = clamp01(v); }), { step: 0.05, min: 0, max: 1 })),
            colorField('Glow colour', m.emissive || '#000000', (v) => change((doc) => { doc.materials.find((x) => x.id === m.id).emissive = v; })),
            textureFields(m),
            el('div', { class: 'row' },
                el('button', { type: 'button', onclick: () => { state.currentMaterial = m.id; renderMaterials(); toast(`New blocks use ${m.name}`); } }, state.currentMaterial === m.id ? 'In use for new blocks' : 'Use for new blocks'),
                state.selection?.kind === 'block' ? el('button', { type: 'button', onclick: () => editSelected((b) => { b.materialId = m.id; }) }, 'Apply to selected') : null),
            el('span', { class: 'empty' }, `${count} block${count === 1 ? '' : 's'}`));
        root.append(card);
    }
    root.append(el('button', { type: 'button', onclick: () => change((doc) => { const id = newId('mat'); doc.materials.push({ id, name: `Material ${doc.materials.length + 1}`, color: '#8899aa', roughness: 0.7 }); state.currentMaterial = id; }) }, 'Add material'));
}
const clamp01 = (v) => Math.max(0, Math.min(1, v));

// Texture for a block material: a ready-made one or the user's image, tiled every `tile` metres.
function textureFields(m) {
    const value = !m.texture ? '' : (BUILTIN_TEXTURES.find((t) => t.id === m.textureId) ? m.textureId : 'image');
    const opts = [['', 'None (plain colour)'], ...BUILTIN_TEXTURES.map((t) => [t.id, t.name]), ['image', m.texture && value === 'image' ? `Image: ${m.textureName || 'yours'}` : 'Your image…']];
    const wrap = el('div', {});
    wrap.append(selectField('Texture', value, opts, (v) => {
        if (v === 'image') { pickTextureImage(m.id); return; }
        if (!v) { change((doc) => { const x = doc.materials.find((y) => y.id === m.id); delete x.texture; delete x.textureId; delete x.textureName; }); return; }
        setMaterialTexture(m.id, () => builtinTexturePack(v), v);
    }));
    if (m.texture) {
        wrap.append(numberField('Texture size (m per repeat)', m.tile ?? 2, (v) => change((doc) => { doc.materials.find((x) => x.id === m.id).tile = Math.max(0.1, Math.min(100, v)); }), { step: 0.5, min: 0.1 }));
        if (!getAsset(m.texture)) wrap.append(el('p', { class: 'empty' }, 'This texture is not stored in this browser: pick it again.'));
    }
    return wrap;
}
async function setMaterialTexture(materialId, make, builtinId = null) {
    let pack;
    try { pack = await make(); } catch (e) { toast(`Could not use that texture: ${e.message || e}`); renderMaterials(); return; }
    const key = await fileKey(pack.bytes);
    registerAsset(key, pack.asset);
    await putFile(key, pack.bytes, pack.name);
    change((doc) => {
        const x = doc.materials.find((y) => y.id === materialId);
        if (!x.texture) { x.color = '#ffffff'; x.tile = pack.tile; }   // the colour tints the texture
        x.texture = key; x.textureName = pack.name;
        if (builtinId) x.textureId = builtinId; else delete x.textureId;
    });
    toast(`Texture ${pack.name}: the colour tints it, Texture size sets how big it repeats`, 5000);
}
function pickTextureImage(materialId) {
    const input = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp' });
    input.addEventListener('change', () => { const f = input.files[0]; if (f) setMaterialTexture(materialId, () => imageTexturePack(f)); else renderMaterials(); });
    input.click();
}

function renderEnvironment() {
    const root = $('#environment');
    root.textContent = '';
    const env = state.doc.environment;
    const setEnv = (key) => (v) => change((doc) => { doc.environment[key] = v; });
    root.append(el('div', { class: 'card' }, el('strong', {}, 'Sky'),
        colorField('Top', env.skyTop, setEnv('skyTop')),
        colorField('Horizon', env.skyHorizon, setEnv('skyHorizon')),
        colorField('Bottom', env.skyBottom, setEnv('skyBottom'))));
    root.append(el('div', { class: 'card' }, el('strong', {}, 'Fog'),
        colorField('Colour', env.fogColor, setEnv('fogColor')),
        numberField('Density (0 = off)', env.fogDensity, (v) => setEnv('fogDensity')(Math.max(0, v)), { step: 0.001, min: 0 }),
        numberField('View distance (m)', env.farPlane, (v) => setEnv('farPlane')(Math.max(100, v)), { step: 50, min: 100 })));
    root.append(el('div', { class: 'card' }, el('strong', {}, 'Ambient light'),
        colorField('From the sky', env.hemiSky, setEnv('hemiSky')),
        colorField('From the ground', env.hemiGround, setEnv('hemiGround')),
        numberField('Strength', env.hemiIntensity, (v) => setEnv('hemiIntensity')(Math.max(0, v)), { step: 0.05, min: 0 }),
        numberField('Shadow darkness (0–1)', env.shadowStrength, (v) => setEnv('shadowStrength')(clamp01(v)), { step: 0.05, min: 0, max: 1 })));
    root.append(el('h3', {}, 'Sun lights'));
    root.append(el('p', { class: 'empty' }, 'Use two or three. Only one may cast shadows; without lights the map renders black.'));
    state.doc.lights.forEach((l, i) => {
        const setL = (key) => (v) => change((doc) => { doc.lights[i][key] = v; if (key === 'castsShadow' && v) doc.lights.forEach((o, j) => { if (j !== i) o.castsShadow = false; }); });
        root.append(el('div', { class: 'card' },
            el('div', { class: 'card-head' }, el('strong', {}, `Light ${i + 1}`), el('button', { type: 'button', class: 'danger', onclick: () => change((doc) => { doc.lights.splice(i, 1); }) }, 'Remove')),
            colorField('Colour', l.color, setL('color')),
            el('div', { class: 'row' },
                numberField('Strength', l.intensity, (v) => setL('intensity')(Math.max(0, v)), { step: 0.05, min: 0 }),
                numberField('Compass (°)', l.yaw, (v) => setL('yaw')(((v % 360) + 360) % 360), { step: 5 }),
                numberField('Height (°)', l.pitch, (v) => setL('pitch')(Math.max(1, Math.min(90, v))), { step: 5, min: 1, max: 90 })),
            checkField('Casts shadows', l.castsShadow, setL('castsShadow'))));
    });
    if (state.doc.lights.length < 4) root.append(el('button', { type: 'button', onclick: () => change((doc) => { doc.lights.push({ id: newId('light'), color: '#ffffff', intensity: 0.4, yaw: 0, pitch: 45, castsShadow: false }); }) }, 'Add light'));
}

function renderChecklist() {
    const issues = validate(state.doc);
    if (state.doc.base && !docAsset(state.doc)) issues.unshift({ level: 'error', text: `The original map file (${state.doc.base.file}) is not loaded, so its pieces are not shown and the map cannot be exported. Open that .evmap again.` });
    if (state.doc.navNodes.length) {
        const nav = navReport(state.doc);
        if (nav.unreachableSpawns.length) issues.push({ level: 'warn', text: `Bots cannot reach ${spawnNames(nav.unreachableSpawns)} (no nav node nearby in the main area).` });
        if (nav.areas > 1) issues.push({ level: 'warn', text: `The nav graph has ${nav.areas} separate areas: bots cannot travel between them.` });
    } else {
        const i = issues.findIndex((x) => /nav nodes/.test(x.text));
        if (i >= 0) issues[i] = { level: 'warn', text: 'No bot nav nodes: bots will stand still. Auto nav (Gameplay) can generate them.' };
    }
    const errors = issues.filter((i) => i.level === 'error').length;
    const badge = $('#issue-count');
    badge.textContent = issues.length || '';
    badge.className = `badge ${errors ? 'error' : issues.length ? 'warn' : ''}`;
    const root = $('#checklist');
    root.textContent = '';
    const ul = el('ul', { class: 'issues' });
    if (!issues.length) ul.append(el('li', { class: 'ok' }, 'Everything on ev.io’s submission checklist is covered.'));
    for (const i of issues) ul.append(el('li', { class: i.level }, i.text));
    root.append(ul);
    // Which game modes the map is ready for.
    const modes = el('ul', { class: 'issues modes' });
    for (const m of modeReadiness(state.doc)) {
        modes.append(el('li', { class: m.ok ? (m.notes.length ? 'warn' : 'ok') : 'error' },
            el('strong', {}, `${m.ok ? '✓' : '✗'} ${m.name}`), ...m.notes.map((n) => el('div', { class: 'mode-note' }, n))));
    }
    root.append(el('h3', {}, 'Game modes'), modes);
    const asset = docAsset(state.doc);
    const modelTris = asset ? (state.doc.models || []).reduce((s, m) => s + (asset.meshes[m.mesh]?.submeshes.reduce((t, sm) => t + sm.indexBuffer.length / 3, 0) || 0), 0) : 0;
    const tris = modelTris + state.doc.blocks.reduce((s, b) => s + buildBlockTriangles(b).positions.length / 9, 0);
    root.append(el('dl', { class: 'stat-grid' },
        ...(state.doc.base ? [el('dt', {}, 'Opened from'), el('dd', {}, state.doc.base.file), el('dt', {}, 'Map pieces'), el('dd', {}, (state.doc.models || []).length)] : []),
        el('dt', {}, 'Blocks'), el('dd', {}, state.doc.blocks.length),
        el('dt', {}, 'Triangles'), el('dd', {}, tris.toLocaleString()),
        el('dt', {}, 'Player spawns'), el('dd', {}, state.doc.playerSpawns.length),
        el('dt', {}, 'Weapon spawns'), el('dd', {}, state.doc.weaponSpawns.length),
        el('dt', {}, 'Nav nodes'), el('dd', {}, state.doc.navNodes.length),
        el('dt', {}, 'Camera paths'), el('dd', {}, state.doc.cameraPaths.length)));
    root.append(el('p', { class: 'empty' }, 'Keep the map above the kill zone at y = −30 (the red plane): anything that falls below it dies.'));
}

function setTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-body').forEach((b) => { b.hidden = b.dataset.body !== tab; });
}

// ------------------------------------------------------------------ files
function slug(name) { return (name || 'map').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'map'; }
function download(bytes, filename, type) {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const a = el('a', { href: url, download: filename });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}
async function saveProject() {
    // Imported models and textures go inside the project file, so it opens anywhere; an opened
    // official map stays out (open that .evmap again on another computer).
    const files = {};
    for (const key of docAssetKeys(state.doc)) {
        if (key === state.doc.base?.key) continue;
        const rec = await getFile(key).catch(() => null);
        if (rec) files[key] = { name: rec.name || '', data: bytesToBase64(rec.bytes) };
    }
    const out = Object.keys(files).length ? { ...state.doc, files } : state.doc;
    download(JSON.stringify(out, null, 1), `${slug(state.doc.name)}.mapproject.json`, 'application/json');
    toast('Project saved');
}
function bytesToBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
}
function base64ToBytes(b64) {
    const s = atob(b64), out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
}
// ------------------------------------------------------------------ opening .evmap files
// Opening an .evmap makes a new map from it: its pieces become editable models, its spawns, weapons,
// teleporters, nav nodes, camera paths, lights and sky become the editor's own. The file itself is
// kept in the browser, so a reload shows its pieces again. Opening the file a project was made
// from (when it is missing, e.g. on another computer) just reattaches it.
const baseLoads = new Map();
function ensureBase(doc) {
    for (const key of docAssetKeys(doc)) {
        if (!key || getAsset(key) || baseLoads.has(key)) continue;
        baseLoads.set(key, getFile(key).then((rec) => {
            if (!rec) { renderChecklist(); return; }
            registerAsset(key, readEvmap(rec.bytes.buffer.slice(rec.bytes.byteOffset, rec.bytes.byteOffset + rec.bytes.byteLength)));
            if (docAssetKeys(state.doc).includes(key)) refresh();
        }).catch(() => {}));
    }
}
// Files still needed: every stored map or model the map, its undo history (or the library) names.
function keepStoredFiles(extra = []) {
    const inUse = new Set(extra);
    for (const s of [JSON.stringify(state.doc), ...state.undo, ...state.redo]) for (const m of s.matchAll(/sha256:[0-9a-f]{32}/g)) inUse.add(m[0]);
    for (const k of libraryKeys()) inUse.add(k);
    pruneFiles([...inUse]);
}
function libraryKeys() { return state.libraryKeys || []; }

// ------------------------------------------------------------------ the prop library
// Props saved from any map (blocks, imported models, pieces of an official map), placed into any
// other: see libraryItemFrom / placeLibraryItem in src/model/edit.js.
async function renderLibrary() {
    const items = await listLibrary();
    state.libraryKeys = [...new Set(items.flatMap((it) => it.keys || []))];
    const list = $('#library-list');
    list.textContent = '';
    $('#library-hint').hidden = items.length > 0;
    for (const it of items) {
        const c = it.counts || {};
        const parts = [c.models && `${c.models} model${c.models > 1 ? 's' : ''}`, c.blocks && `${c.blocks} block${c.blocks > 1 ? 's' : ''}`,
            (c.playerSpawns || c.weaponSpawns || c.navNodes || c.teleporters) && 'gameplay'].filter(Boolean).join(' · ');
        const missing = (it.keys || []).filter((k) => !getAsset(k));
        list.append(el('div', { class: 'library-item' },
            el('button', { type: 'button', class: 'library-place', title: `Place “${it.name}” in the middle of the view`, onclick: () => placeFromLibrary(it) },
                el('span', { class: 'library-name' }, it.name), el('span', { class: 'library-meta' }, parts || 'empty')),
            el('button', { type: 'button', class: 'icon-btn library-del', title: `Delete “${it.name}” from the library`, 'aria-label': `Delete ${it.name}`, onclick: () => removeFromLibrary(it) }, '×')));
        if (missing.length) for (const k of missing) ensureAssetLoaded(k);
    }
}
// Load a stored file (an imported model, an opened map) a library prop needs.
function ensureAssetLoaded(key) {
    if (getAsset(key) || baseLoads.has(key)) return;
    baseLoads.set(key, getFile(key).then((rec) => {
        if (!rec) return;
        registerAsset(key, readEvmap(rec.bytes.buffer.slice(rec.bytes.byteOffset, rec.bytes.byteOffset + rec.bytes.byteLength)));
        refresh();
    }).catch(() => {}));
}
async function saveToLibrary() {
    const sel = state.selected.filter((s) => s.kind !== 'brCircle' && s.kind !== 'cameraPaths');
    if (!sel.length) { toast('Select what to save first'); return; }
    const first = findSelected();
    const suggested = sel.length === 1 && first ? itemName(state.selection.kind, first, 0).replace(/\s+\d+$/, '') : `Prop ${new Date().toLocaleDateString()}`;
    const name = prompt('Name for this prop in the library:', suggested);
    if (name === null) return;
    const item = libraryItemFrom(state.doc, sel, name.trim() || suggested);
    if (!(await putLibraryItem(item))) { toast('This browser could not save to the library'); return; }
    await renderLibrary();
    toast(`Saved “${item.name}” to the library: place it in any map from the Library list`, 5000);
}
function placeFromLibrary(item) {
    for (const k of item.keys || []) ensureAssetLoaded(k);
    const at = viewport.viewCentrePoint();
    let sel = [];
    change((doc) => { sel = placeLibraryItem(doc, item, { x: round(at.x), y: round(at.y), z: round(at.z) }); });
    selectMany(sel);
    toast(`Placed “${item.name}”`);
}
async function removeFromLibrary(item) {
    if (!confirm(`Delete “${item.name}” from the library? Maps that already use it keep their copy.`)) return;
    await deleteLibraryItem(item.id);
    await renderLibrary();
    keepStoredFiles();
}

// ------------------------------------------------------------------ importing 3D models
// A .glb / .gltf / .obj becomes an asset pack (src/model/modelimport.js) kept in the browser like an
// opened map, and one piece (more for a very big model) placed at the middle of the view.
async function importModel(files) {
    if (!files || !files.length) return;
    toast('Importing the model…', 30000);
    let loaded, pack;
    try {
        loaded = await loadModelFiles(files);
        pack = await sceneToPack(loaded.scene, { kind: loaded.kind });
    } catch (e) {
        toast(`Could not import the model: ${e.message || e}`, 7000);
        return;
    }
    // Models made in centimetres come in 100x too big.
    let scale = 1;
    const biggest = Math.max(pack.size.x, pack.size.y, pack.size.z);
    if (biggest > 800 && confirm(`This model is ${Math.round(biggest)} m across: it was probably made in centimetres. Scale it down 100x?`)) scale = 0.01;
    const bytes = writeEvmap(packEvmap(pack));
    const key = await fileKey(bytes);
    registerAsset(key, readEvmap(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
    const kept = await putFile(key, bytes, loaded.name);
    const at = viewport.viewCentrePoint();
    const ids = [];
    change((doc) => {
        for (const p of pack.pieces) {
            const simple = p.triangles > 3000 && p.proxy !== undefined;
            const m = {
                id: newId('mdl'), name: pack.pieces.length > 1 ? `${loaded.name} ${ids.length + 1}` : loaded.name, source: `${loaded.name} (imported)`,
                asset: key, mesh: p.mesh, ...(p.proxy !== undefined ? { proxy: p.proxy } : {}), materials: p.materials,
                position: { x: round(at.x), y: round(at.y), z: round(at.z) }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: scale, y: scale, z: scale },
                render: true, collide: true, collisionMode: simple ? 'simple' : 'full', shadows: true, collisionLayer: 1,
            };
            doc.models.push(m);
            ids.push(m.id);
        }
    });
    selectMany(ids.map((id) => ({ kind: 'models', id })));
    viewport.frameSelection();
    const coll = pack.triangles > 3000 ? 'simple collision (change it under Collision)' : 'collision with its exact shape';
    toast(`Imported ${loaded.name}: ${pack.triangles.toLocaleString()} triangles, ${pack.textures.length} texture(s), ${coll}.${kept ? '' : ' This browser could not keep a copy: it will be gone after a reload.'}`, 7000);
    keepStoredFiles([key]);
}
// Where the game is played: the spawns' extent plus a margin (official maps carry backdrop scenery
// hundreds of metres across, which would put the view deep in the fog).
function playArea(doc) {
    const ps = doc.playerSpawns.map((s) => s.position);
    if (ps.length < 2) return docBounds(doc);
    const m = 12;
    return { min: [Math.min(...ps.map((p) => p.x)) - m, Math.min(...ps.map((p) => p.y)), Math.min(...ps.map((p) => p.z)) - m],
        max: [Math.max(...ps.map((p) => p.x)) + m, Math.max(...ps.map((p) => p.y)) + 4, Math.max(...ps.map((p) => p.z)) + m] };
}
async function openEvmap(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let parsed;
    try { parsed = readEvmap(bytes.buffer); } catch { toast('That file is not an .evmap map, or it is damaged.'); return; }
    const key = await fileKey(bytes);
    registerAsset(key, parsed);
    if (state.doc.base?.key === key) {
        refresh();
        toast(`Reattached ${file.name}`);
    } else {
        const name = file.name.replace(/\.evmap$/i, '').replace(/[_-]+/g, ' ').trim() || 'Opened map';
        const { doc, report } = importEvmap(parsed, { key, name });
        doc.base.file = file.name;
        state.undo.push(JSON.stringify(state.doc));
        state.redo = [];
        state.doc = doc;
        state.selection = null;
        state.selected = [];
        state.piecesOpen = false;
        refresh();
        viewport.frameBox(playArea(doc));
        const dropped = report.dropped.length ? ` Not kept: ${report.dropped.join(', ')}.` : '';
        toast(`Opened ${file.name}: ${report.models} pieces, ${report.triangles.toLocaleString()} triangles, ${doc.playerSpawns.length} spawns.${dropped}`, 6000);
    }
    const kept = await putFile(key, bytes, file.name);
    if (!kept) toast('This browser could not keep a copy of the map file: after a reload, open it again to see its pieces.', 7000);
    // Keep only files the map, its undo history or the library still uses.
    keepStoredFiles([key]);
}
function openProject(file) {
    if (/\.evmap$/i.test(file.name)) { openEvmap(file); return; }
    const reader = new FileReader();
    reader.onload = () => {
        try {
            const raw = JSON.parse(reader.result);
            const files = raw && raw.files; if (raw) delete raw.files;
            const doc = normaliseDocument(raw);
            for (const [key, f] of Object.entries(files || {})) {
                try {
                    const bytes = base64ToBytes(f.data);
                    registerAsset(key, readEvmap(bytes.buffer));
                    putFile(key, bytes, f.name);
                } catch { /* a damaged entry: that piece shows as not loaded */ }
            }
            state.undo.push(JSON.stringify(state.doc));
            state.doc = doc;
            state.selection = null;
            refresh();
            toast(`Opened ${doc.name}`);
        } catch (e) {
            toast('That file is not an EV.IO Map Editor project (.mapproject.json).');
        }
    };
    reader.readAsText(file);
}

let lastExport = null;
function openExport() {
    const body = $('#export-body');
    body.textContent = '';
    const issues = validate(state.doc);
    try {
        const compiled = compileDocument(state.doc);
        const bytes = writeEvmap(compiled);
        lastExport = bytes;
        const mb = bytes.length / (1024 * 1024);
        const tris = compiled.meshes.reduce((s, m) => s + m.submeshes.reduce((t, sm) => t + sm.indexBuffer.length / 3, 0), 0);
        body.append(el('dl', { class: 'stat-grid' },
            el('dt', {}, 'File size'), el('dd', {}, mb >= 0.1 ? `${mb.toFixed(2)} MB` : `${(bytes.length / 1024).toFixed(1)} KB`),
            el('dt', {}, 'Objects (after merging)'), el('dd', {}, compiled.rootObject.children.length),
            el('dt', {}, 'Triangles'), el('dd', {}, tris.toLocaleString()),
            el('dt', {}, 'Materials'), el('dd', {}, (compiled.materialsEx || compiled.materials).length)));
        if (mb > 10) issues.unshift({ level: 'error', text: 'Over ev.io’s 10 MB map limit.' });
        $('#export-download').disabled = false;
    } catch (e) {
        lastExport = null;
        issues.unshift({ level: 'error', text: e.message });
        $('#export-download').disabled = true;
    }
    const ul = el('ul', { class: 'issues' });
    if (!issues.length) ul.append(el('li', { class: 'ok' }, 'Ready to upload.'));
    for (const i of issues) ul.append(el('li', { class: i.level }, i.text));
    body.append(ul);
    body.append(el('p', { class: 'empty' }, 'Upload at ev.io/node/add/map with a 166×70 PNG thumbnail and a 2000×902 JPEG large image. Until ev.io staff approve it, you can play it on a custom server.'));
    $('#export-dialog').showModal();
}

// ------------------------------------------------------------------ export glTF
// The map as players see it (mirrored in x like the game loads it), with materials, textures, sun
// lights and empties for spawns, weapon spawns and teleporters. Invisible collision is left out.
function exportGltf() {
    let out;
    try { out = evmapToGltfFile(compileDocument(state.doc), { name: state.doc.name }); }
    catch (e) { toast(`Could not export glTF: ${e.message}`, 6000); return; }
    download(out.bytes, `${slug(state.doc.name)}.gltf`, 'model/gltf+json');
    const mb = out.bytes.length / (1024 * 1024);
    toast(`Exported ${slug(state.doc.name)}.gltf: ${out.stats.pieces} pieces, ${out.stats.materials} materials, ${out.stats.textures} textures (${mb >= 0.1 ? mb.toFixed(2) + ' MB' : (out.bytes.length / 1024).toFixed(1) + ' KB'})`, 5000);
}

// ------------------------------------------------------------------ export images
// ev.io's upload form (ev.io/node/add/map) wants a 166×70 PNG thumbnail and a 2000×902 JPEG large
// image. Both are rendered from the map itself; the thumbnail is supersampled 4× so it stays crisp.
const IMAGE_SPECS = {
    large: { width: 2000, height: 902, type: 'image/jpeg', quality: 0.9, ext: 'jpg', supersample: 1 },
    thumb: { width: 166, height: 70, type: 'image/png', ext: 'png', supersample: 4 },
};
const images = { large: null, thumb: null };

function imageViews() {
    const views = [{ value: 'view', label: 'The current view', pose: null }];
    state.doc.cameraPaths.forEach((c, i) => {
        views.push({ value: `cam${i}s`, label: `Camera path ${i + 1}, start`, pose: c.start });
        views.push({ value: `cam${i}e`, label: `Camera path ${i + 1}, end`, pose: c.end });
    });
    return views;
}

function canvasToBlob(canvas, spec) {
    return new Promise((resolve) => canvas.toBlob(resolve, spec.type, spec.quality));
}

async function renderImages() {
    const views = imageViews();
    const chosen = views.find((v) => v.value === $('#images-view').value) || views[0];
    for (const key of ['large', 'thumb']) {
        const spec = IMAGE_SPECS[key];
        const canvas = viewport.renderStill(spec.width, spec.height, chosen.pose, spec.supersample);
        const blob = await canvasToBlob(canvas, spec);
        if (images[key]) URL.revokeObjectURL(images[key].url);
        images[key] = { blob, url: URL.createObjectURL(blob) };
        $(`#${key}-preview`).src = images[key].url;
        $(`#${key}-size`).textContent = blob.size >= 1024 * 1024 ? `${(blob.size / 1048576).toFixed(2)} MB` : `${Math.round(blob.size / 1024)} KB`;
    }
}

function openImages() {
    const sel = $('#images-view');
    const previous = sel.value;
    sel.textContent = '';
    const views = imageViews();
    for (const v of views) sel.append(el('option', { value: v.value }, v.label));
    // Default to the first camera path's start: it is the view players get in the menu.
    sel.value = views.some((v) => v.value === previous) ? previous : (views[1]?.value || 'view');
    $('#images-dialog').showModal();
    renderImages().catch((e) => toast(`Could not render the images: ${e.message}`));
}

function downloadImage(key) {
    const img = images[key];
    if (!img) return;
    const spec = IMAGE_SPECS[key];
    download(img.blob, `${slug(state.doc.name)}-${key === 'large' ? 'large' : 'thumbnail'}-${spec.width}x${spec.height}.${spec.ext}`, spec.type);
}

// ------------------------------------------------------------------ bot nav nodes
function openNavDialog() {
    $('#nav-result').textContent = '';
    $('#nav-replace').checked = true;
    $('#nav-dialog').showModal();
}
function runNavGeneration() {
    const spacing = parseFloat($('#nav-spacing').value) || 4;
    const replaceAll = $('#nav-replace').checked;
    const t0 = performance.now();
    const { nodes, stats } = generateNavNodes(state.doc, { spacing });
    const ms = Math.round(performance.now() - t0);
    const out = $('#nav-result');
    out.textContent = '';
    if (!nodes.length) {
        out.append(el('ul', { class: 'issues' }, el('li', { class: 'error' }, 'No walkable floor found. Add solid blocks to stand on first.')));
        return;
    }
    change((doc) => { doc.navNodes = replaceAll ? nodes : [...doc.navNodes, ...nodes]; });
    select(null);
    const report = navReport(state.doc);
    const items = [el('li', { class: 'ok' }, `${stats.nodes} nodes and ${stats.links} links in ${ms} ms.`)];
    if (report.areas > 1) items.push(el('li', { class: 'warn' }, `The graph has ${report.areas} separate areas. Bots cannot travel between them; connect them with a ramp or stairs, or delete stray islands.`));
    if (report.unreachableSpawns.length) items.push(el('li', { class: 'warn' }, `Bots cannot reach ${spawnNames(report.unreachableSpawns)}.`));
    out.append(el('ul', { class: 'issues' }, ...items));
    toast(`Generated ${stats.nodes} nav nodes`);
}
function spawnNames(indices) {
    const names = indices.map((i) => itemName('playerSpawns', state.doc.playerSpawns[i], i));
    return names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
}

// ------------------------------------------------------------------ toast
let toastTimer;
function toast(text, ms = 2200) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ------------------------------------------------------------------ wiring
function buildPalettes() {
    const blocks = $('#palette-blocks');
    for (const p of BLOCK_PIECES) {
        const piece = { kind: 'block', key: `b:${p.label}`, ...p };
        const round = p.shape === 'cylinder';
        blocks.append(el('button', { type: 'button', class: 'piece', 'data-key': piece.key, title: `${p.label} (${p.size.x}×${p.size.y}×${p.size.z} m)`, onclick: () => setTool('place', piece) },
            el('span', { class: `swatch shape${round ? ' round' : ''}` }), p.label));
    }
    const objs = $('#palette-objects');
    for (const p of OBJECT_PIECES) {
        const piece = { kind: 'object', key: `o:${p.label}`, ...p };
        const sw = el('span', { class: 'swatch round' });
        sw.style.background = p.color;
        objs.append(el('button', { type: 'button', class: 'piece', 'data-key': piece.key, title: p.title, onclick: () => (p.instant ? addInstantPiece(p) : setTool('place', piece)) }, sw, p.label));
    }
}

function bindUi() {
    document.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', () => {
        if (b.dataset.tool === 'place') setTool('place', state.piece || { kind: 'block', key: 'b:Box', ...BLOCK_PIECES[0] });
        else if (b.dataset.tool === 'sculpt') setTool('sculpt');
        else setTool('select');
    }));
    document.querySelectorAll('[data-brush]').forEach((b) => b.addEventListener('click', () => {
        viewport.sculptBrush.mode = b.dataset.brush;
        document.querySelectorAll('[data-brush]').forEach((x) => x.classList.toggle('active', x === b));
    }));
    $('#brush-radius').addEventListener('change', (e) => { viewport.sculptBrush.radius = Math.max(0.5, Math.min(100, parseFloat(e.target.value) || 5)); });
    $('#brush-strength').addEventListener('change', (e) => { viewport.sculptBrush.strength = Math.max(0.05, Math.min(1, parseFloat(e.target.value) || 0.5)); });
    document.querySelectorAll('[data-gizmo]').forEach((b) => b.addEventListener('click', () => setGizmo(b.dataset.gizmo)));
    document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
    $('#grid-size').addEventListener('change', (e) => viewport.setGrid(parseFloat(e.target.value)));
    $('#map-name').addEventListener('change', (e) => change((doc) => { doc.name = e.target.value.trim() || 'Untitled map'; }));
    $('#btn-new').addEventListener('click', () => {
        if (!confirm('Start a new map? Unsaved changes stay in undo history until you reload.')) return;
        change((doc) => Object.assign(doc, newDocument()));
        select(null);
    });
    $('#btn-open').addEventListener('click', () => $('#file-input').click());
    $('#btn-import-model').addEventListener('click', () => $('#model-input').click());
    $('#model-input').addEventListener('change', (e) => { const f = [...e.target.files]; e.target.value = ''; importModel(f); });
    $('#file-input').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) openProject(f); e.target.value = ''; });
    $('#btn-save').addEventListener('click', saveProject);
    $('#btn-undo').addEventListener('click', undo);
    $('#btn-redo').addEventListener('click', redo);
    $('#btn-export').addEventListener('click', openExport);
    $('#btn-gltf').addEventListener('click', exportGltf);
    $('#btn-images').addEventListener('click', openImages);
    $('#nav-generate').addEventListener('click', runNavGeneration);
    $('#btn-walk').addEventListener('click', startWalkTest);
    $('#walk-exit').addEventListener('click', () => viewport.endWalk());
    $('#frame-save').addEventListener('click', () => viewport.endFraming(true));
    $('#frame-cancel').addEventListener('click', () => viewport.endFraming(false));
    $('#work-light').addEventListener('change', (e) => viewport.setWorkLight(e.target.checked));
    $('#show-invisible').addEventListener('change', (e) => { viewport.showInvisible = e.target.checked; viewport.sync(state.doc); });
    $('#images-view').addEventListener('change', () => renderImages().catch((e) => toast(`Could not render the images: ${e.message}`)));
    $('#download-thumb').addEventListener('click', () => downloadImage('thumb'));
    $('#download-large').addEventListener('click', () => downloadImage('large'));
    $('#export-download').addEventListener('click', () => { if (lastExport) { download(lastExport, `${slug(state.doc.name)}.evmap`, 'application/octet-stream'); toast('Exported .evmap'); } });

    const typingNow = () => /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName);
    document.addEventListener('copy', (e) => {
        if (typingNow() || !state.selected.length) return;
        const text = copySelection();
        if (text) { e.clipboardData.setData('text/plain', text); e.preventDefault(); }
    });
    document.addEventListener('cut', (e) => {
        if (typingNow() || !state.selected.length) return;
        const text = copySelection();
        if (text) { e.clipboardData.setData('text/plain', text); e.preventDefault(); deleteSelected(); }
    });
    document.addEventListener('paste', (e) => {
        if (typingNow()) return;
        e.preventDefault();
        pasteText(e.clipboardData.getData('text/plain'));
    });

    window.addEventListener('keydown', (e) => {
        const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName);
        const mod = e.ctrlKey || e.metaKey;
        if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { if (!typing) { e.preventDefault(); undo(); } return; }
        if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { if (!typing) { e.preventDefault(); redo(); } return; }
        if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveProject(); return; }
        if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSelected(); return; }
        if (mod && e.key.toLowerCase() === 'a' && !typing) { e.preventDefault(); selectAll(); return; }
        if (typing || mod) return;
        const k = e.key.toLowerCase();
        if (k === 'v') setTool('select');
        else if (k === 't') setTool('sculpt');
        else if (k === 'b') setTool('place', state.piece || { kind: 'block', key: 'b:Box', ...BLOCK_PIECES[0] });
        else if (k === 'w') setGizmo('translate');
        else if (k === 'e') setGizmo('rotate');
        else if (k === 'r') setGizmo('scale');
        else if (k === 'f') viewport.frameSelection();
        else if (k === 'home') { e.preventDefault(); viewWholeMap(); }
        else if (k === '1') viewport.setView('top');
        else if (k === '2') viewport.setView('front');
        else if (k === '3') viewport.setView('side');
        else if (k === '4') viewport.setView('angle');
        else if (e.key === '?') toggleNavHelp();
        else if (k === 'p') startWalkTest();
        else if (e.key === '[') rotateSelection(90);
        else if (e.key === ']') rotateSelection(-90);
        else if (k === 'h' && e.shiftKey) showAll();
        else if (k === 'h') setFlag('hidden', true);
        else if (k === 'delete' || k === 'backspace') { e.preventDefault(); deleteSelected(); }
        else if (k === 'escape') {
            // Esc first stops a playing camera preview; only a second Esc stops placing or deselects.
            if (viewport.flyover) { viewport.stopFlyover(); toast('Camera preview stopped'); }
            else if (state.tool === 'place') setTool('select');
            else select(null);
        }
    });
}
function viewWholeMap() {
    const box = docBounds(state.doc);
    if (box) viewport.setView('angle', box); else viewport.setView('angle');
}
function toggleNavHelp(show) {
    const card = $('#nav-help');
    const open = show ?? card.hidden;
    card.hidden = !open;
    $('#btn-nav-help').setAttribute('aria-expanded', open ? 'true' : 'false');
}
// Blocks and Gameplay fold away (click the heading) to give the Scene list room; remembered.
function bindFoldingSections() {
    const KEY = 'evio-map-editor:folded';
    let folded = {};
    try { folded = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { folded = {}; }
    document.querySelectorAll('section[data-fold]').forEach((sec) => {
        const name = sec.dataset.fold;
        const h2 = sec.querySelector('h2');
        const btn = el('button', { type: 'button', class: 'fold-toggle', 'aria-expanded': 'true' },
            el('span', { class: 'caret', 'aria-hidden': 'true' }, '▾'), h2.textContent);
        h2.textContent = '';
        h2.append(btn);
        const apply = () => {
            const shut = !!folded[name];
            sec.classList.toggle('folded', shut);
            btn.setAttribute('aria-expanded', shut ? 'false' : 'true');
            btn.querySelector('.caret').textContent = shut ? '▸' : '▾';
            btn.title = shut ? 'Show' : 'Fold away';
        };
        btn.addEventListener('click', () => {
            folded[name] = !folded[name];
            try { localStorage.setItem(KEY, JSON.stringify(folded)); } catch (e) { /* storage blocked */ }
            apply();
        });
        apply();
    });
}

function bindViewTools() {
    document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
        if (b.dataset.view === 'all') viewWholeMap(); else viewport.setView(b.dataset.view);
    }));
    $('#btn-nav-help').addEventListener('click', () => toggleNavHelp());
    $('#nav-help-close').addEventListener('click', () => toggleNavHelp(false));
    $('#scene-search').addEventListener('input', () => renderOutliner());
    $('#scene-search').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; renderOutliner(); e.target.blur(); } });
    // First visit: show how to move around once.
    try {
        if (!localStorage.getItem('evio-map-editor:nav-help-seen')) { toggleNavHelp(true); localStorage.setItem('evio-map-editor:nav-help-seen', '1'); }
    } catch (e) { /* storage blocked */ }
}

function setGizmo(mode) {
    document.querySelectorAll('[data-gizmo]').forEach((b) => b.classList.toggle('active', b.dataset.gizmo === mode));
    viewport.setGizmoMode(mode);
}

// For the browser tests and the devtools console.
window.__mapEditor = { state, viewport };

buildPalettes();
bindUi();
bindViewTools();
bindFoldingSections();
renderLibrary();
setTool('select');
refresh();
