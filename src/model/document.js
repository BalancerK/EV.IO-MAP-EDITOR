// The editor's map document: plain JSON, in GAME coordinates (what you see in ev.io).
// compile.js turns it into the .evmap structure; nothing here knows about the file format.

export const DOC_VERSION = 1;

let counter = 0;
export const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${(counter++).toString(36)}`;

export const COLLISION = {
    SOLID: 'solid',          // rendered and collides
    VISUAL: 'visual',        // rendered, players and bullets pass through
    INVISIBLE: 'invisible',  // collides but is not drawn (invisible walls, simplified collision)
};

export const TEAMS = ['neutral', 'team1', 'team2'];

// Collision layers a block can be on (the node's collision group). The game's player/bullet mask
// is 1, plus 8 while someone is still on a battle royale drop ship, plus 4 while a battle royale
// game is waiting to start. So: 'world' always collides, 'ship' is the drop ship (gone once
// everyone has jumped), 'doors' only holds players in before the start (the ship's doors).
export const LAYERS = { world: 1, ship: 8, doors: 4 };
export const layerOf = (value) => (value === 8 ? 'ship' : value === 4 ? 'doors' : 'world');

// Nav node tags the game uses: 'Bot Party' marks the drop ship deck (its average is the ship's
// centre), 'Bot Exits' the ship's doors, 'Ground' ordinary floor.
export const NAV_TAGS = ['', 'Ground', 'Bot Party', 'Bot Exits'];

export const DEFAULT_MATERIALS = [
    { id: 'mat_concrete', name: 'Concrete', color: '#9aa1a8', roughness: 0.8 },
    { id: 'mat_floor', name: 'Floor', color: '#6b7178', roughness: 0.7 },
    { id: 'mat_sand', name: 'Sand', color: '#d7c49e', roughness: 0.9 },
    { id: 'mat_brick', name: 'Brick', color: '#a8553f', roughness: 0.85 },
    { id: 'mat_grass', name: 'Grass', color: '#5f8f4a', roughness: 0.9 },
    { id: 'mat_metal', name: 'Metal', color: '#7d8a99', roughness: 0.35 },
    { id: 'mat_wood', name: 'Wood', color: '#8a6440', roughness: 0.75 },
    { id: 'mat_accent', name: 'Accent', color: '#e0a526', roughness: 0.5 },
];

export function defaultEnvironment() {
    // Defaults taken from an official map (Bishop), so a fresh map already looks like ev.io.
    return {
        skyTop: '#4db4ff',
        skyHorizon: '#bfd1ff',
        skyBottom: '#bce1ff',
        fogColor: '#bfd0ff',
        fogDensity: 0.007,
        hemiSky: '#abd4ff',
        hemiGround: '#bb9e8c',
        hemiIntensity: 0.3,
        farPlane: 1000,
        shadowStrength: 0.75,
    };
}

export function defaultLights() {
    // Bishop's three directional lights: a warm and a cool fill, and one white shadow caster.
    // yaw/pitch describe the direction the light TRAVELS (compile.js: lightDirection).
    return [
        { id: newId('light'), color: '#ff6f71', intensity: 0.2, yaw: 145.2, pitch: 40, castsShadow: false },
        { id: newId('light'), color: '#70acff', intensity: 0.3, yaw: 250.6, pitch: 40, castsShadow: false },
        { id: newId('light'), color: '#ffffff', intensity: 1.0, yaw: 50.0, pitch: 40, castsShadow: true },
    ];
}

export function newDocument(name = 'Untitled map') {
    const floor = { id: newId('blk'), shape: 'box', position: { x: 0, y: -0.5, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, size: { x: 60, y: 1, z: 60 }, materialId: 'mat_floor', collision: COLLISION.SOLID, shadows: true };
    return {
        version: DOC_VERSION,
        name,
        materials: DEFAULT_MATERIALS.map((m) => ({ ...m })),
        blocks: [floor],
        models: [],          // pieces of an opened .evmap (see importer.js); their geometry lives in doc.base
        base: null,          // the opened .evmap the models come from (importer.js), or null
        playerSpawns: [
            { id: newId('spawn'), position: { x: -20, y: 0.1, z: 0 }, yaw: 270, team: 'neutral' },
            { id: newId('spawn'), position: { x: 20, y: 0.1, z: 0 }, yaw: 90, team: 'neutral' },
        ],
        weaponSpawns: [],
        teleporters: [],
        navNodes: [],
        flagStands: [],      // capture the flag: team 1's and team 2's flag
        bombSites: [],       // search and destroy: where the bomb can be planted
        cameraPaths: [],
        lights: defaultLights(),
        brCircle: null,
        environment: defaultEnvironment(),
    };
}

// Bring an older or partial document up to the current shape.
export function normaliseDocument(doc) {
    const base = newDocument(doc.name);
    const out = { ...base, ...doc, version: DOC_VERSION };
    out.environment = { ...defaultEnvironment(), ...(doc.environment || {}) };
    if (!out.base) out.base = null;
    // Projects saved before flag stands and bomb sites were editable kept them in base (file space).
    if (!Array.isArray(doc.flagStands) && out.base && Array.isArray(out.base.flagSpawns)) {
        out.flagStands = out.base.flagSpawns.map((f, i) => ({ id: newId('flag'), position: { x: -f.position.x, y: f.position.y, z: f.position.z }, team: i === 0 ? 'team1' : 'team2' }));
    }
    if (!Array.isArray(doc.bombSites) && out.base && Array.isArray(out.base.bombSites)) {
        out.bombSites = out.base.bombSites.map((b) => ({ id: newId('bomb'), position: { x: -b.position.x, y: b.position.y, z: b.position.z }, radius: b.radius }));
    }
    for (const key of ['materials', 'blocks', 'models', 'playerSpawns', 'weaponSpawns', 'teleporters', 'navNodes', 'flagStands', 'bombSites', 'cameraPaths', 'lights']) {
        if (!Array.isArray(out[key])) out[key] = base[key];
    }
    return out;
}

// Pre-export checklist, from ev.io's own map guide.
export function validate(doc) {
    const issues = [];
    const add = (level, text) => issues.push({ level, text });
    if (!doc.playerSpawns.length) add('error', 'No player spawns: everyone would spawn at the map origin.');
    if (!doc.blocks.some((b) => b.collision !== COLLISION.VISUAL) && !(doc.models || []).some((m) => m.collide)) add('error', 'Nothing has collision: players would fall through the map.');
    if (!doc.lights.length) add('error', 'No lights: the map would render black.');
    if (doc.lights.filter((l) => l.castsShadow).length > 1) add('warn', 'More than one shadow-casting light: the game uses only the first.');
    if (!doc.weaponSpawns.length) add('warn', 'No weapon spawns: pickup weapons will not appear.');
    if (!doc.navNodes.length) add('warn', 'No bot nav nodes: bots will stand still.');
    if (!doc.cameraPaths.length) add('warn', 'No camera paths: the menu camera will not move.');
    for (const s of doc.playerSpawns) if (s.position.y < -30) { add('error', 'A player spawn is below the kill zone (y = -30).'); break; }
    if (doc.blocks.length && !(doc.models || []).length && doc.blocks.every((b) => b.position.y < -30)) add('error', 'The whole map is below the kill zone (y = -30).');
    if (doc.teleporters.some((t) => !t.destinations?.length)) add('warn', 'A teleporter has no destination (it will do nothing).');
    return issues;
}

// Which game modes the map is ready for, and what is missing for the others. Rules from the
// game's own mode code (gameModes in the 1-7-1 client).
export function modeReadiness(doc) {
    const spawns = doc.playerSpawns || [];
    const t1 = spawns.filter((s) => s.team === 'team1').length, t2 = spawns.filter((s) => s.team === 'team2').length;
    const flags = doc.flagStands || [], bombs = doc.bombSites || [];
    const nav = doc.navNodes || [];
    const party = nav.filter((n) => n.layer === 'Bot Party'), exits = nav.filter((n) => n.layer === 'Bot Exits');
    const blocksOn = (layer) => (doc.blocks || []).some((b) => (b.layer || 'world') === layer && b.collision !== COLLISION.VISUAL)
        || (doc.models || []).some((m) => m.collide && layerOf(m.collisionLayer ?? 1) === layer);
    const out = [];
    const mode = (name, ok, notes) => out.push({ name, ok, notes: notes.filter(Boolean) });
    const teamNote = t1 && t2 ? null : 'Team spawns (Team 1 and Team 2) are optional: without them teams spawn anywhere.';
    mode('Deathmatch, Swords, Sniper Shotgun, Survival', spawns.length > 0, [spawns.length ? null : 'Needs player spawns.']);
    mode('Team Deathmatch, Infection, Last Team Standing', spawns.length > 0, [spawns.length ? null : 'Needs player spawns.', spawns.length ? teamNote : null]);
    mode('Capture the Flag', flags.some((f) => f.team === 'team1') && flags.some((f) => f.team === 'team2'), [
        flags.some((f) => f.team === 'team1') ? null : 'Needs Team 1\'s flag stand.',
        flags.some((f) => f.team === 'team2') ? null : 'Needs Team 2\'s flag stand.',
        flags.filter((f) => f.team === 'team1').length > 1 || flags.filter((f) => f.team === 'team2').length > 1 ? 'Only the first flag stand of each team is used.' : null,
    ]);
    mode('Search and Destroy', bombs.length > 0, [bombs.length ? null : 'Needs at least one bomb site.', bombs.length && !(t1 && t2) ? 'Team spawns keep attackers and defenders apart (Team 2 attacks).' : null]);
    const shipOk = party.length > 0 && exits.length > 0 && blocksOn('ship');
    let offShip = 0;
    if (party.length) {
        const cy = party.reduce((s, n) => s + n.position.y, 0) / party.length;
        offShip = spawns.filter((s) => s.position.y < cy - 100).length;
    }
    mode('Battle Royale', shipOk && spawns.length > 0, [
        doc.brCircle ? null : 'No battle royale circle: the zone starts around the spawns.',
        party.length ? null : 'Needs a drop ship: \'Bot Party\' nav nodes on its deck (Drop ship in Gameplay adds one).',
        exits.length ? null : 'Needs \'Bot Exits\' nav nodes at the ship\'s doors (bots jump out there).',
        blocksOn('ship') ? null : 'The ship\'s floor and walls need the Drop ship collision layer (they disappear once everyone has jumped).',
        blocksOn('doors') ? null : 'No Ship door blocks: players can leave the ship before the game starts.',
        offShip ? `${offShip} spawn(s) are not on the ship: everyone starts at a spawn, so these players start on the ground.` : null,
    ]);
    return out;
}
