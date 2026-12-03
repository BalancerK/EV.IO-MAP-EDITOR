// A ready-made battle royale drop ship, modelled on the official ones (Formation, Baron,
// Issitoq): a long deck high above the map with side doors, everything the game needs to run it.
//   - deck, walls and roof on the 'ship' collision layer (8): solid while anyone is still aboard,
//     gone once everyone has jumped
//   - door panels on the 'doors' layer (4): solid only while the game waits to start
//   - 'Bot Party' nav nodes on the deck (their average is the ship's centre, which the game uses
//     for the glide and the ship damage) and 'Bot Exits' nodes at the doors (where bots jump out)
//   - player spawns on the deck: in battle royale everyone starts at a spawn
// Pure data, no DOM or three.js (tests/test_modes.js).
import { COLLISION, newId } from './document.js';

const DECK = { width: 30, length: 136, thickness: 1 };
const WALL = { height: 4, thickness: 1 };
const DOOR_Z = [-48, -16, 16, 48];   // door centres along each side, as on Formation
const DOOR_WIDTH = 6;

/**
 * @param doc     the map (for its size and the battle royale circle)
 * @param options { centre?: {x, z}, height?: number, materialId?: string, spawns?: number }
 * @returns { blocks, navNodes, playerSpawns, centre, deckY }
 */
export function buildDropShip(doc, options = {}) {
    const top = mapTop(doc);
    const deckY = options.height ?? Math.max(300, Math.round(top + 400));
    const c = options.centre || (doc.brCircle ? doc.brCircle.position : mapCentre(doc));
    const cx = Math.round(c.x), cz = Math.round(c.z);
    const mat = options.materialId || 'mat_metal';
    const blocks = [];
    const block = (x, y, z, sx, sy, sz, layer, extra = {}) => blocks.push({
        id: newId('blk'), shape: 'box', position: { x: cx + x, y, z: cz + z }, rotation: { x: 0, y: 0, z: 0 },
        size: { x: sx, y: sy, z: sz }, materialId: mat, collision: COLLISION.SOLID, shadows: true, layer, ...extra,
    });
    const hw = DECK.width / 2, hl = DECK.length / 2;
    // Deck (its top at deckY) and roof.
    block(0, deckY - DECK.thickness / 2, 0, DECK.width, DECK.thickness, DECK.length, 'ship');
    block(0, deckY + WALL.height + 0.5, 0, DECK.width, 1, DECK.length, 'ship');
    // End walls.
    for (const s of [-1, 1]) block(0, deckY + WALL.height / 2, s * (hl - WALL.thickness / 2), DECK.width, WALL.height, WALL.thickness, 'ship');
    // Side walls with door gaps, and a door panel in each gap.
    const edges = [-hl, ...DOOR_Z.flatMap((z) => [z - DOOR_WIDTH / 2, z + DOOR_WIDTH / 2]), hl];
    for (const s of [-1, 1]) {
        const x = s * (hw - WALL.thickness / 2);
        for (let i = 0; i < edges.length; i += 2) {
            const z0 = edges[i], z1 = edges[i + 1];
            if (z1 - z0 > 0.01) block(x, deckY + WALL.height / 2, (z0 + z1) / 2, WALL.thickness, WALL.height, z1 - z0, 'ship');
        }
        for (const z of DOOR_Z) block(x, deckY + WALL.height / 2, z, WALL.thickness * 0.6, WALL.height, DOOR_WIDTH, 'doors', { materialId: options.doorMaterialId || 'mat_accent' });
    }

    // Nav: a grid on the deck ('Bot Party'), an exit just inside each door ('Bot Exits').
    const navNodes = [];
    const grid = new Map();
    const xs = [-hw + 4, 0, hw - 4];
    for (let z = -hl + 8; z <= hl - 8; z += 12) for (const x of xs) {
        const n = { id: newId('nav'), position: { x: cx + x, y: deckY, z: cz + z }, links: [], layer: 'Bot Party' };
        grid.set(`${x},${z}`, n);
        navNodes.push(n);
    }
    for (const [key, n] of grid) {
        const [x, z] = key.split(',').map(Number);
        const right = grid.get(`${xs[xs.indexOf(x) + 1]},${z}`), ahead = grid.get(`${x},${z + 12}`);
        if (right) n.links.push(right.id);
        if (ahead) n.links.push(ahead.id);
    }
    for (const s of [-1, 1]) for (const z of DOOR_Z) {
        const e = { id: newId('nav'), position: { x: cx + s * (hw - 2), y: deckY, z: cz + z }, links: [], layer: 'Bot Exits' };
        let best = null, bd = Infinity;
        for (const n of grid.values()) { const d = Math.hypot(n.position.x - e.position.x, n.position.z - e.position.z); if (d < bd) { bd = d; best = n; } }
        if (best) e.links.push(best.id);
        navNodes.push(e);
    }

    // Spawns along the deck, facing the length of the ship.
    const count = options.spawns ?? 16;
    const playerSpawns = [];
    for (let i = 0; i < count; i++) {
        const row = Math.floor(i / 2), side = i % 2 ? 1 : -1;
        const z = -hl + 12 + row * ((DECK.length - 24) / Math.max(1, Math.ceil(count / 2) - 1));
        playerSpawns.push({ id: newId('spawn'), position: { x: cx + side * 6, y: deckY + 0.1, z: cz + Math.round(z) }, yaw: side < 0 ? 90 : 270, team: 'neutral' });
    }
    return { blocks, navNodes, playerSpawns, centre: { x: cx, z: cz }, deckY };
}

function mapTop(doc) {
    let top = 0;
    for (const b of doc.blocks || []) if ((b.layer || 'world') === 'world') top = Math.max(top, b.position.y + (b.size?.y || 0) / 2);
    for (const m of doc.models || []) top = Math.max(top, m.position?.y ?? 0);
    return top;
}

function mapCentre(doc) {
    const ps = [...(doc.blocks || []).filter((b) => (b.layer || 'world') === 'world').map((b) => b.position), ...(doc.models || []).map((m) => m.position)].filter(Boolean);
    if (!ps.length) return { x: 0, z: 0 };
    return { x: ps.reduce((s, p) => s + p.x, 0) / ps.length, z: ps.reduce((s, p) => s + p.z, 0) / ps.length };
}
