// The 3D view: renders the document, picks, places and transforms things. It never edits the
// document directly — every change goes through the callbacks the app passes in, so undo/redo and
// autosave see all of them.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { buildBlockTriangles, worldUVs, rotationMatrix, sculptHeights, terrainHeightAt } from '../model/geometry.js';
import { lightDirection, cameraForward, hexToRgb, shadowSettingsFor } from '../model/compile.js';
import { COLLISION } from '../model/document.js';
import { buildWalkWorld, newPlayer, stepPlayer, PLAYER } from '../model/walk.js';
import { docAsset, getAsset, assetKeyOf, docAssetKeys } from '../model/assets.js';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';

// Opened official maps reach 600k triangles: a bounding-volume tree per mesh keeps clicking and
// hovering instant (three.js would otherwise test every triangle).
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const COLORS = { spawn: 0x4fd47a, team1: 0x4f8fff, team2: 0xff8a3d, weapon: 0xb07cff, teleport: 0xff5d5d, nav: 0xffd84a, navParty: 0x4cc9f0, navExit: 0xff5d5d, camera: 0x4cc9f0, select: 0xf0a830, br: 0xff5d5d, kill: 0xff3b30, bomb: 0xff3b8a };
const KILL_Y = -30;
const deg = THREE.MathUtils.degToRad;
const rad = THREE.MathUtils.radToDeg;

// ---------------------------------------------------------------- render like the game
// ev.io 1-7-1 renders with an older three.js: no colour management, no tone mapping, linear output,
// legacy light units, VSM shadows, and toon materials through three.js's threeTone gradient. It
// also patches two shader chunks. All of that is reproduced here so the editor (and the Upload
// images renders) look like the game.
THREE.ColorManagement.enabled = false;

// Game fog (its "HackFogExpSmooth"): the stronger of exp2 fog at the map's density and a linear
// fade over the last 30% of the view distance. Used through THREE.Fog(color, density, farPlane).
THREE.ShaderChunk.fog_fragment = `
#ifdef USE_FOG
	#ifdef FOG_EXP2
		float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
	#else
		float fogLastMile = ( clamp( vFogDepth / fogFar, 0.7, 1.0 ) - 0.7 ) / 0.3;
		float fogExp2 = 1.0 - exp( - fogNear * fogNear * vFogDepth * vFogDepth );
		float fogFactor = max( fogLastMile, fogExp2 );
	#endif
	gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );
#endif
`;

// Game shadow patch: a shadow darkens direct light only down to (1 - shadowStrength), and with
// EV_USE_SHADOW_HACK a face turned away from the sun counts as fully shadowed.
{
    const from = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';
    const to = `float evShadow = ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;
		#if defined( EV_USE_SHADOW_HACK )
			evShadow *= dot( directLight.direction, geometryNormal ) > 0.0 ? 1.0 : 0.0;
		#endif
		#if defined( SHADOW_INV_STRENGTH )
			directLight.color *= max( SHADOW_INV_STRENGTH, evShadow );
		#else
			directLight.color *= evShadow;
		#endif`;
    if (THREE.ShaderChunk.lights_fragment_begin.includes(from)) {
        THREE.ShaderChunk.lights_fragment_begin = THREE.ShaderChunk.lights_fragment_begin.replace(from, to);
    } else {
        console.warn('[map-editor] three.js shadow chunk changed: game shadow strength not applied');
    }
}

// The game's toon gradient is three.js's examples/textures/gradientMaps/threeTone.jpg, loaded with
// default (linear) filtering. That image is 3 x 1 pixels of grey 64 / 128 / 255, so its pixels are
// built in here rather than downloaded: no network race, the same shading on every load.
// (Loading the image into a DataTexture used to fail at random: DataTexture uploads raw pixel data,
// so whichever of the two reached the GPU first decided whether the map rendered lit or dark.)
const toonGradient = new THREE.DataTexture(new Uint8Array([64, 64, 64, 255, 128, 128, 128, 255, 255, 255, 255, 255]), 3, 1);
toonGradient.magFilter = THREE.LinearFilter;
toonGradient.minFilter = THREE.LinearFilter;
toonGradient.generateMipmaps = false;
toonGradient.needsUpdate = true;

export class Viewport {
    constructor(container, callbacks) {
        this.container = container;
        this.cb = callbacks;   // { onSelect(sel), onPlace(point, normal, hitBlockId), onTransform(sel, {position, rotation, size}), onHover(point) }
        this.doc = null;
        this.selection = null;
        this.tool = 'select';
        this.grid = 1;
        this.placing = null;   // { kind: 'block'|'object', shape|type }
        this.blockMeshes = new Map();
        this.modelObjects = new Map();   // imported map pieces, by id
        this.showInvisible = true;       // draw invisible walls (translucent) in the editor view
        // Geometry and material caches per asset (the opened map, and each imported model / library
        // prop pack): key -> { geometries: Map(meshIndex -> BufferGeometry), materials: [] }.
        this.assetCaches = new Map();
        this.objectGroups = new Map();
        this.materialCache = new Map();

        const renderer = this.renderer = new THREE.WebGLRenderer({ antialias: true });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.VSMShadowMap;           // the game's shadow type
        renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // the game writes colours as-is
        renderer.useLegacyLights = true;                        // the game's light units
        container.appendChild(renderer.domElement);

        const scene = this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(70, 1, 0.1, 2000);
        this.camera.position.set(38, 30, 38);

        this.orbit = new OrbitControls(this.camera, renderer.domElement);
        this.orbit.target.set(0, 0, 0);
        this.orbit.enableDamping = true;
        this.orbit.dampingFactor = 0.12;
        this.orbit.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
        this.orbit.screenSpacePanning = true;
        // Scroll zooms towards whatever is under the mouse, not the middle of the screen.
        this.orbit.zoomToCursor = true;
        this.orbit.minDistance = 0.5;
        this.orbit.maxDistance = 1800;

        this.gizmo = new TransformControls(this.camera, renderer.domElement);
        this.gizmo.setTranslationSnap(this.grid);
        this.gizmo.setRotationSnap(deg(15));
        this.gizmo.addEventListener('dragging-changed', (e) => {
            this.orbit.enabled = !e.value;
            if (!e.value) this.commitGizmo();
        });
        scene.add(this.gizmo);

        // World furniture.
        this.sky = makeSkyDome();
        scene.add(this.sky);
        this.gridHelper = new THREE.GridHelper(400, 400, 0x4a5866, 0x26313b);
        this.gridHelper.material.transparent = true;
        this.gridHelper.material.opacity = 0.55;
        this.gridHelper.position.y = 0.002;
        scene.add(this.gridHelper);
        const kill = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.MeshBasicMaterial({ color: COLORS.kill, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false }));
        kill.rotation.x = -Math.PI / 2;
        kill.position.y = KILL_Y;
        scene.add(kill);
        this.killPlane = kill;
        this.groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

        this.hemi = new THREE.HemisphereLight(0xabd4ff, 0xbb9e8c, 0.3);
        scene.add(this.hemi);
        // Editor-only work light (off by default, so the view matches the game): lifts dark faces
        // when building inside unlit areas. Never part of exported maps or rendered images.
        this.ambient = new THREE.AmbientLight(0xffffff, 0);
        scene.add(this.ambient);
        this.framing = null;
        this.lights = [];

        this.contentRoot = new THREE.Group();
        scene.add(this.contentRoot);
        this.objectRoot = new THREE.Group();
        scene.add(this.objectRoot);

        this.ghost = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: COLORS.select, transparent: true, opacity: 0.35, depthWrite: false }));
        this.ghost.visible = false;
        scene.add(this.ghost);
        this.ghostEdges = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: COLORS.select }));
        this.ghost.add(this.ghostEdges);

        this.selectionBox = new THREE.BoxHelper(undefined, COLORS.select);
        this.selectionBox.visible = false;
        scene.add(this.selectionBox);
        // Multi-selection: one outline per selected item, and a pivot the gizmo moves the group by.
        this.selected = [];
        this.extraBoxes = [];
        this.pivot = new THREE.Object3D();
        scene.add(this.pivot);
        this.groupDrag = null;
        this.gizmo.addEventListener('objectChange', () => this.applyGroupDrag());
        this.marqueeEl = document.createElement('div');
        this.marqueeEl.className = 'marquee';
        this.marqueeEl.hidden = true;
        container.appendChild(this.marqueeEl);
        this.navKeys = new Set();

        this.raycaster = new THREE.Raycaster();
        this.pointer = new THREE.Vector2();
        this.bindPointer();
        this.bindFramingInput();
        this.walk = null;
        this.bindWalkInput();
        this.bindArrowKeys();
        this.resizeObserver = new ResizeObserver(() => this.resize());
        this.resizeObserver.observe(container);
        this.resize();
        this.flyover = null;
        const loop = () => { requestAnimationFrame(loop); this.frame(); };
        loop();
    }

    resize() {
        const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
        this.renderer.setSize(w, h);
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
    }

    frame() {
        const now = performance.now();
        const dt = Math.min(0.1, (now - (this._lastFrame || now)) / 1000);
        this._lastFrame = now;
        if (this.walk) this.stepWalk(dt);
        else if (this.framing) this.stepFraming(dt);
        else if (this.flyover) this.stepFlyover();
        else { this.stepCamAnim(); this.orbit.update(); }
        if (!this.framing && !this.flyover && !this.walk) this.stepArrowKeys(dt);
        if (this.selectionBox.visible && this.selectedObject3D()) this.selectionBox.update();
        for (const b of this.extraBoxes) if (b.visible && b.userData.obj) b.update();
        this.sky.position.copy(this.camera.position);
        this.renderer.render(this.scene, this.camera);
    }

    setGrid(size) { this.grid = size; this.gizmo.setTranslationSnap(size); }
    setWorkLight(on) { this.ambient.intensity = on ? 0.45 : 0; }
    setTool(tool, placing = null) {
        this.tool = tool;
        this.placing = placing;
        this.ghost.visible = false;
        if (this.brushRing) this.brushRing.visible = false;
        if (tool === 'place' || tool === 'sculpt') this.gizmo.detach();
        else this.attachGizmo();
    }
    setGizmoMode(mode) { this.gizmo.setMode(mode); this.attachGizmo(); }

    // ------------------------------------------------------------------ document -> scene
    sync(doc) {
        this.doc = doc;
        this.syncEnvironment(doc);
        this.syncBlocks(doc);
        this.syncModels(doc);
        this.syncObjects(doc);
        this.attachGizmo();
    }

    materialFor(block) {
        if (block.collision === COLLISION.INVISIBLE) {
            return this.cachedMaterial('invisible', () => new THREE.MeshBasicMaterial({ color: 0xff5d5d, transparent: true, opacity: 0.18, depthWrite: false }));
        }
        // The game's map material (bundle: buildEVMaterial): toon shading through the threeTone
        // gradient, dithered, front faces drawn, both sides casting shadows, plus the shadow-strength
        // and away-from-sun defines its patched shader reads.
        const m = this.doc.materials.find((x) => x.id === block.materialId) || this.doc.materials[0];
        const inv = (1 - (this.doc.environment.shadowStrength ?? 0.75)).toFixed(4);
        const map = this.blockTexture(m);
        const key = `${m?.id}|${m?.color}|${m?.opacity ?? 1}|${m?.emissive || ''}|${inv}|${map ? m.texture : ''}`;
        return this.cachedMaterial(key, () => new THREE.MeshToonMaterial({
            map,
            color: new THREE.Color(m?.color || '#9aa1a8'),
            emissive: new THREE.Color(m?.emissive || '#000000'),
            opacity: m?.opacity ?? 1,
            transparent: (m?.opacity ?? 1) < 0.99,
            gradientMap: toonGradient,
            dithering: true,
            side: THREE.FrontSide,
            shadowSide: THREE.DoubleSide,
            defines: { TOON: '', SHADOW_INV_STRENGTH: inv, EV_USE_SHADOW_HACK: '' },
        }));
    }
    // A textured block material's image (a stored one-texture pack), loaded once per texture.
    blockTexture(m) {
        if (!m || !m.texture) return null;
        const asset = getAsset(m.texture);
        const t = asset && asset.textures && asset.textures[0];
        if (!t) return null;
        this.blockTextures = this.blockTextures || new Map();
        let tex = this.blockTextures.get(m.texture);
        if (!tex) {
            const url = URL.createObjectURL(new Blob([t.data], { type: t.format === 1 ? 'image/jpeg' : 'image/png' }));
            tex = new THREE.TextureLoader().load(url, () => URL.revokeObjectURL(url));
            tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
            this.blockTextures.set(m.texture, tex);
        }
        return tex;
    }
    // Metres per texture repeat for a block (0 when its material has no texture).
    blockTile(block) {
        if (block.collision === COLLISION.INVISIBLE) return 0;
        const m = this.doc.materials.find((x) => x.id === block.materialId);
        return m && this.blockTexture(m) ? (m.tile > 0 ? m.tile : 2) : 0;
    }
    cachedMaterial(key, make) {
        if (!this.materialCache.has(key)) this.materialCache.set(key, make());
        return this.materialCache.get(key);
    }

    syncBlocks(doc) {
        const seen = new Set();
        for (const block of doc.blocks) {
            seen.add(block.id);
            // Textured blocks tile in world space, so their UVs change when they move or turn.
            const tile = this.blockTile(block);
            const sig = JSON.stringify([block.shape, block.size, block.steps, block.segments, tile, tile ? [block.position, block.rotation] : 0]);
            let mesh = this.blockMeshes.get(block.id);
            if (!mesh || mesh.userData.sig !== sig) {
                if (mesh) { this.contentRoot.remove(mesh); mesh.geometry.dispose(); }
                mesh = new THREE.Mesh(localBlockGeometry(block, tile), this.materialFor(block));
                mesh.userData = { sig, kind: 'block', id: block.id };
                this.contentRoot.add(mesh);
                this.blockMeshes.set(block.id, mesh);
            }
            mesh.material = this.materialFor(block);
            mesh.userData.invisible = block.collision === COLLISION.INVISIBLE;   // hidden in rendered images
            mesh.position.set(block.position.x, block.position.y, block.position.z);
            mesh.rotation.set(deg(block.rotation.x), deg(block.rotation.y), deg(block.rotation.z), 'XYZ');
            mesh.scale.set(1, 1, 1);
            mesh.visible = !block.hidden && (this.showInvisible || block.collision !== COLLISION.INVISIBLE);
            mesh.userData.locked = !!block.locked;
            mesh.castShadow = block.collision !== COLLISION.INVISIBLE && block.shadows !== false;
            mesh.receiveShadow = block.collision !== COLLISION.INVISIBLE;
        }
        for (const [id, mesh] of this.blockMeshes) {
            if (!seen.has(id)) { this.contentRoot.remove(mesh); mesh.geometry.dispose(); this.blockMeshes.delete(id); }
        }
    }

    // ------------------------------------------------------------------ opened maps' own pieces
    // Built the way the game builds them (bundle buildThreeModel / buildEVMaterialEx): the file's
    // meshes with its materials and textures. The meshes are mirrored here once (the game mirrors
    // the whole scene instead), so each piece's transform is an ordinary game-space one.
    assetCache(key, asset) {
        let c = this.assetCaches.get(key);
        if (c && c.asset === asset) return c;
        if (c) this.dropAssetCache(key);
        c = { asset, geometries: new Map(), materials: this.buildModelMaterials(asset) };
        this.assetCaches.set(key, c);
        return c;
    }
    dropAssetCache(key) {
        const c = this.assetCaches.get(key);
        if (!c) return;
        for (const g of c.geometries.values()) { g.disposeBoundsTree?.(); g.dispose(); }
        for (const m of c.materials) { m.map?.dispose(); m.normalMap?.dispose(); m.emissiveMap?.dispose(); m.dispose(); }
        this.assetCaches.delete(key);
    }
    buildModelMaterials(asset) {
        const loader = new THREE.TextureLoader();
        const textures = asset.textures.map((t) => {
            const url = URL.createObjectURL(new Blob([t.data], { type: t.format === 1 ? 'image/jpeg' : 'image/png' }));
            const tex = loader.load(url, () => URL.revokeObjectURL(url));
            tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
            return tex;
        });
        const inv = (1 - (this.doc?.environment?.shadowStrength ?? 0.75)).toFixed(4);
        const list = asset.materialsEx || asset.materials.map((material) => ({ shader: 0, material }));
        return list.map((e) => {
            const m = e.material;
            if (e.shader === 0 && m) {
                const mat = new THREE.MeshToonMaterial({
                    color: new THREE.Color(m.color?.r ?? 1, m.color?.g ?? 1, m.color?.b ?? 1),
                    opacity: m.colorAlpha ?? 1, transparent: (m.colorAlpha ?? 1) < 0.99,
                    gradientMap: toonGradient, dithering: true, side: THREE.FrontSide, shadowSide: THREE.DoubleSide,
                    defines: { TOON: '', SHADOW_INV_STRENGTH: inv, EV_USE_SHADOW_HACK: '' },
                });
                if (m.colorMapIndex !== undefined && textures[m.colorMapIndex]) mat.map = textures[m.colorMapIndex];
                if (m.emissionColor) mat.emissive = new THREE.Color(m.emissionColor.r, m.emissionColor.g, m.emissionColor.b);
                if (m.emissionMapIndex !== undefined && textures[m.emissionMapIndex]) mat.emissiveMap = textures[m.emissionMapIndex];
                if (m.emissionIntensity !== undefined) mat.emissiveIntensity = m.emissionIntensity;
                if (m.normalMapIndex !== undefined && m.normalMapIndex >= 0 && textures[m.normalMapIndex]) { mat.normalMap = textures[m.normalMapIndex]; mat.normalScale.y = -1; }
                return mat;
            }
            // Shaders 1 and 2 draw as flat unlit colour in game; 3 is a billboard placeholder.
            const c = m && m.color ? new THREE.Color(m.color.r, m.color.g, m.color.b) : new THREE.Color(1, 1, 1);
            return new THREE.MeshBasicMaterial({ color: c, side: THREE.FrontSide });
        });
    }
    modelGeometry(cache, index) {
        const asset = cache.asset;
        let g = cache.geometries.get(index);
        if (g) return g;
        const mesh = asset.meshes[index];
        g = new THREE.BufferGeometry();
        const v = Float32Array.from(mesh.vertexBuffer);
        for (let i = 0; i < v.length; i += 3) v[i] = -v[i];
        g.setAttribute('position', new THREE.BufferAttribute(v, 3));
        if (mesh.normalBuffer && mesh.normalBuffer.length) {
            const n = Float32Array.from(mesh.normalBuffer);
            for (let i = 0; i < n.length; i += 3) n[i] = -n[i];
            g.setAttribute('normal', new THREE.BufferAttribute(n, 3));
        }
        if (mesh.uvBuffer && mesh.uvBuffer.length) g.setAttribute('uv', new THREE.BufferAttribute(Float32Array.from(mesh.uvBuffer), 2));
        const total = mesh.submeshes.reduce((s, sm) => s + sm.indexBuffer.length, 0);
        const index32 = new Uint32Array(total);
        let o = 0;
        mesh.submeshes.forEach((sm, h) => {
            const ib = sm.indexBuffer;
            for (let i = 0; i + 2 < ib.length; i += 3) { index32[o + i] = ib[i]; index32[o + i + 1] = ib[i + 2]; index32[o + i + 2] = ib[i + 1]; }
            g.addGroup(o, ib.length, h);
            o += ib.length;
        });
        g.setIndex(new THREE.BufferAttribute(index32, 1));
        if (!g.getAttribute('normal')) g.computeVertexNormals();
        g.computeBoundingSphere();
        g.computeBoundingBox();
        g.computeBoundsTree();
        cache.geometries.set(index, g);
        return g;
    }
    syncModels(doc) {
        // Drop caches of assets the map no longer uses (a closed map, a deleted import).
        const keys = new Set(docAssetKeys(doc));
        for (const k of [...this.assetCaches.keys()]) if (!keys.has(k) || !getAsset(k)) this.dropAssetCache(k);
        const inv = (1 - (doc.environment.shadowStrength ?? 0.75)).toFixed(4);
        for (const c of this.assetCaches.values()) for (const m of c.materials) if (m.defines && m.defines.SHADOW_INV_STRENGTH !== inv) { m.defines.SHADOW_INV_STRENGTH = inv; m.needsUpdate = true; }
        const seen = new Set();
        for (const md of doc.models || []) {
            const key = assetKeyOf(doc, md);
            const asset = key ? getAsset(key) : null;
            if (!asset) continue;
            const cache = this.assetCache(key, asset);
            const mesh0 = asset.meshes[md.mesh];
            if (!mesh0 || !mesh0.vertexBuffer.length) continue;
            seen.add(md.id);
            const sig = JSON.stringify([key, md.mesh, md.materials, md.render, !!md.matrix]);
            let obj = this.modelObjects.get(md.id);
            if (!obj || obj.userData.sig !== sig) {
                if (obj) this.contentRoot.remove(obj);
                const geo = this.modelGeometry(cache, md.mesh);
                const mats = md.render
                    ? mesh0.submeshes.map((_, h) => cache.materials[md.materials[Math.min(h, md.materials.length - 1)] ?? 0] || cache.materials[0])
                    // Official maps wrap whole areas in invisible collision: drawn fainter than a block's.
                    : this.cachedMaterial('invisible-piece', () => new THREE.MeshBasicMaterial({ color: 0xff5d5d, transparent: true, opacity: 0.07, depthWrite: false }));
                const mesh = new THREE.Mesh(geo, mats);
                if (md.matrix) {
                    // A sheared piece: the shape lives in a child's fixed matrix; the parent moves it.
                    obj = new THREE.Group();
                    mesh.matrixAutoUpdate = false;
                    const m = md.matrix.m;
                    mesh.matrix.set(m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, 0, 0, 0, 1);
                    obj.add(mesh);
                } else obj = mesh;
                obj.userData = { sig };
                this.contentRoot.add(obj);
                this.modelObjects.set(md.id, obj);
            }
            const ud = { sig, kind: 'models', id: md.id, locked: !!md.locked, invisible: !md.render };
            obj.traverse((o) => { o.userData = { ...ud }; });
            if (md.matrix) {
                obj.position.set(md.matrix.t[0], md.matrix.t[1], md.matrix.t[2]);
                obj.rotation.set(0, 0, 0); obj.scale.set(1, 1, 1);
            } else {
                obj.position.set(md.position.x, md.position.y, md.position.z);
                obj.rotation.set(deg(md.rotation.x), deg(md.rotation.y), deg(md.rotation.z), 'XYZ');
                obj.scale.set(md.scale.x, md.scale.y, md.scale.z);
            }
            obj.visible = !md.hidden && (this.showInvisible || md.render);
            obj.traverse((o) => { if (o.isMesh) { o.castShadow = md.render && md.shadows; o.receiveShadow = md.render; } });
        }
        for (const [id, obj] of this.modelObjects) if (!seen.has(id)) { this.contentRoot.remove(obj); this.modelObjects.delete(id); }
    }

    syncObjects(doc) {
        for (const g of this.objectGroups.values()) this.objectRoot.remove(g);
        this.objectGroups.clear();
        const add = (kind, item, obj) => {
            obj.userData = { kind, id: item.id };
            // Parents are visited before children, so a camera marker's start/end part flows down.
            obj.traverse((c) => {
                const part = c.userData.part || (c.parent && c.parent.userData.part);
                c.userData = part ? { kind, id: item.id, part } : { kind, id: item.id };
            });
            obj.visible = !item.hidden;
            if (item.locked) obj.traverse((c) => { c.userData.locked = true; });
            this.objectRoot.add(obj);
            this.objectGroups.set(item.id, obj);
        };
        for (const s of doc.playerSpawns) add('playerSpawns', s, markerSpawn(s));
        for (const w of doc.weaponSpawns) add('weaponSpawns', w, markerSphere(w.position, COLORS.weapon, 0.45));
        for (const t of doc.teleporters) add('teleporters', t, markerTeleporter(t));
        for (const n of doc.navNodes) add('navNodes', n, markerSphere(n.position, n.layer === 'Bot Party' ? COLORS.navParty : n.layer === 'Bot Exits' ? COLORS.navExit : COLORS.nav, 0.35));
        for (const f of doc.flagStands || []) add('flagStands', f, markerFlag(f));
        for (const b of doc.bombSites || []) add('bombSites', b, markerBombSite(b));
        for (const c of doc.cameraPaths) add('cameraPaths', c, markerCameraPath(c));
        if (doc.brCircle) add('brCircle', { id: 'brCircle', ...doc.brCircle }, markerCircle(doc.brCircle));

        // Links: nav graph and teleporter destinations (not pickable).
        const linkPts = [];
        const navById = new Map(doc.navNodes.map((n) => [n.id, n]));
        for (const n of doc.navNodes) for (const id of n.links || []) {
            const m = navById.get(id);
            if (m) linkPts.push(n.position.x, n.position.y + 0.35, n.position.z, m.position.x, m.position.y + 0.35, m.position.z);
        }
        const navLines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(linkPts, 3)), new THREE.LineBasicMaterial({ color: COLORS.nav }));
        navLines.userData = { kind: 'decor' };
        this.objectRoot.add(navLines);
        this.objectGroups.set('__navlines', navLines);
        const telePts = [];
        const teleById = new Map(doc.teleporters.map((t) => [t.id, t]));
        for (const t of doc.teleporters) for (const id of t.destinations || []) {
            const d = teleById.get(id);
            if (d) telePts.push(t.position.x, t.position.y + 1, t.position.z, d.position.x, d.position.y + 1, d.position.z);
        }
        const teleLines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(telePts, 3)), new THREE.LineDashedMaterial({ color: COLORS.teleport, dashSize: 1, gapSize: 0.6 }));
        teleLines.computeLineDistances();
        teleLines.userData = { kind: 'decor' };
        this.objectRoot.add(teleLines);
        this.objectGroups.set('__telelines', teleLines);
    }

    syncEnvironment(doc) {
        const env = doc.environment;
        this.sky.material.uniforms.top.value.set(env.skyTop);
        this.sky.material.uniforms.horizon.value.set(env.skyHorizon);
        this.sky.material.uniforms.bottom.value.set(env.skyBottom);
        // THREE.Fog's near carries the density into the game's fog formula (see fog_fragment above).
        this.scene.fog = env.fogDensity > 1e-9 ? new THREE.Fog(new THREE.Color(env.fogColor), env.fogDensity, Math.max(100, env.farPlane || 1000)) : null;
        this.hemi.color.set(env.hemiSky);
        this.hemi.groundColor.set(env.hemiGround);
        this.hemi.intensity = env.hemiIntensity;
        this.camera.far = Math.max(200, env.farPlane || 1000);
        this.camera.updateProjectionMatrix();
        for (const l of this.lights) { this.scene.remove(l); this.scene.remove(l.target); }
        this.lights = [];
        // Placed as the game places them: the shadow caster at the exported shadow position aiming
        // along its direction, with the same box, bias and blur; the others shine from -direction.
        let shadowUsed = false;
        const shadow = shadowSettingsFor(doc);
        for (const l of doc.lights) {
            const light = new THREE.DirectionalLight(new THREE.Color(l.color), l.intensity);
            const d = lightDirection(l);
            light.position.set(-d.x, -d.y, -d.z);
            light.target.position.set(0, 0, 0);
            if (l.castsShadow && !shadowUsed) {
                shadowUsed = true;
                light.position.set(shadow.position.x, shadow.position.y, shadow.position.z);
                light.target.position.set(shadow.position.x + d.x, shadow.position.y + d.y, shadow.position.z + d.z);
                light.castShadow = true;
                light.shadow.mapSize.set(2048, 2048);
                const s = light.shadow.camera;
                s.left = -shadow.halfWidth; s.right = shadow.halfWidth; s.top = shadow.halfHeight; s.bottom = -shadow.halfHeight;
                s.near = 0.5; s.far = shadow.far;
                light.shadow.bias = -3e-4;
                light.shadow.radius = 5;
            }
            this.scene.add(light);
            this.scene.add(light.target);
            this.lights.push(light);
        }
    }

    // ------------------------------------------------------------------ selection & gizmo
    select(sel) { this.selectMany(sel ? [sel] : [], sel); }
    // Several items: the gizmo moves (or turns about the vertical) all of them around their centre.
    selectMany(list, primary = list[list.length - 1] || null) {
        this.selected = list.slice();
        this.selection = primary;
        this.attachGizmo();
    }
    objectFor(sel) {
        if (!sel) return null;
        if (sel.kind === 'block') return this.blockMeshes.get(sel.id) || null;
        if (sel.kind === 'models') return this.modelObjects.get(sel.id) || null;
        const group = this.objectGroups.get(sel.id) || null;
        if (group && sel.kind === 'cameraPaths' && sel.part) return group.children.find((c) => c.userData.part === sel.part) || group;
        return group;
    }
    selectedObject3D() {
        if (!this.selection) return null;
        if (this.selection.kind === 'block') return this.blockMeshes.get(this.selection.id) || null;
        if (this.selection.kind === 'models') return this.modelObjects.get(this.selection.id) || null;
        const group = this.objectGroups.get(this.selection.id) || null;
        if (group && this.selection.kind === 'cameraPaths' && this.selection.part) {
            return group.children.find((c) => c.userData.part === this.selection.part) || group;
        }
        return group;
    }
    attachGizmo() {
        for (const b of this.extraBoxes) { b.visible = false; b.userData.obj = null; }
        if (this.tool === 'select' && this.selected.length > 1) return this.attachGroupGizmo();
        const obj = this.tool === 'select' ? this.selectedObject3D() : null;
        if (!obj) { this.gizmo.detach(); this.selectionBox.visible = false; return; }
        const kind = this.selection.kind;
        // Blocks and map pieces rotate on all axes and resize; markers just move (yaw is edited as a
        // number), and so does a sheared map piece (its shape is a fixed matrix).
        const mode = this.gizmo.getMode();
        const free = kind === 'block' || (kind === 'models' && !(this.doc.models || []).find((m) => m.id === this.selection.id)?.matrix);
        if (!free && mode !== 'translate') this.gizmo.setMode('translate');
        this.gizmo.showX = true; this.gizmo.showY = true; this.gizmo.showZ = true;
        if (kind === 'cameraPaths' && !this.selection.part) { this.gizmo.detach(); }
        else this.gizmo.attach(obj);
        this.selectionBox.setFromObject(obj);
        this.selectionBox.visible = true;
    }
    attachGroupGizmo() {
        const objs = this.selected.map((s) => this.objectFor(s)).filter(Boolean);
        this.selectionBox.visible = false;
        objs.forEach((obj, i) => {
            if (!this.extraBoxes[i]) { const b = new THREE.BoxHelper(undefined, COLORS.select); this.scene.add(b); this.extraBoxes[i] = b; }
            const b = this.extraBoxes[i];
            b.setFromObject(obj); b.userData.obj = obj; b.visible = true;
        });
        if (!objs.length) { this.gizmo.detach(); return; }
        const centre = new THREE.Vector3();
        for (const o of objs) centre.add(o.getWorldPosition(new THREE.Vector3()));
        centre.divideScalar(objs.length);
        this.pivot.position.copy(centre);
        this.pivot.rotation.set(0, 0, 0);
        // A group moves, or turns about the vertical; it is not resized.
        if (this.gizmo.getMode() === 'scale') this.gizmo.setMode('translate');
        const turning = this.gizmo.getMode() === 'rotate';
        this.gizmo.showX = !turning; this.gizmo.showY = true; this.gizmo.showZ = !turning;
        this.gizmo.attach(this.pivot);
        this.groupDrag = { objs, start: objs.map((o) => ({ pos: o.position.clone(), quat: o.quaternion.clone() })), pivot: centre.clone() };
    }
    applyGroupDrag() {
        const g = this.groupDrag;
        if (!g || this.gizmo.object !== this.pivot) return;
        const delta = this.pivot.position.clone().sub(g.pivot);
        const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), this.pivot.rotation.y);
        g.objs.forEach((o, i) => {
            const st = g.start[i];
            const rel = st.pos.clone().sub(g.pivot).applyQuaternion(turn);
            o.position.copy(g.pivot).add(rel).add(delta);
            o.quaternion.copy(turn).multiply(st.quat);
        });
    }
    commitGizmo() {
        const obj = this.gizmo.object;
        if (obj === this.pivot && this.groupDrag) {
            const g = this.groupDrag;
            const delta = this.pivot.position.clone().sub(g.pivot);
            this.cb.onGroupTransform?.(this.selected, {
                delta: { x: round(delta.x), y: round(delta.y), z: round(delta.z) },
                turn: round(rad(this.pivot.rotation.y)),
                pivot: { x: g.pivot.x, y: g.pivot.y, z: g.pivot.z },
            });
            return;
        }
        if (!obj || !this.selection) return;
        const sel = this.selection;
        if (sel.kind === 'block') {
            const block = this.doc.blocks.find((b) => b.id === sel.id);
            if (!block) return;
            const size = { x: round(block.size.x * Math.abs(obj.scale.x)), y: round(block.size.y * Math.abs(obj.scale.y)), z: round(block.size.z * Math.abs(obj.scale.z)) };
            const snapSize = (v) => Math.max(0.05, this.gizmo.getMode() === 'scale' ? Math.round(v / (this.grid / 2)) * (this.grid / 2) || this.grid / 2 : v);
            this.cb.onTransform(sel, {
                position: { x: round(obj.position.x), y: round(obj.position.y), z: round(obj.position.z) },
                rotation: { x: round(rad(obj.rotation.x)), y: round(rad(obj.rotation.y)), z: round(rad(obj.rotation.z)) },
                size: { x: snapSize(size.x), y: snapSize(size.y), z: snapSize(size.z) },
            });
        } else if (sel.kind === 'models') {
            const md = (this.doc.models || []).find((m) => m.id === sel.id);
            if (!md) return;
            const position = { x: round(obj.position.x), y: round(obj.position.y), z: round(obj.position.z) };
            if (md.matrix) { this.cb.onTransform(sel, { position }); return; }
            this.cb.onTransform(sel, {
                position,
                rotation: { x: rad(obj.rotation.x), y: rad(obj.rotation.y), z: rad(obj.rotation.z) },
                scale: { x: obj.scale.x, y: obj.scale.y, z: obj.scale.z },
            });
        } else {
            // Camera markers sit in a group at the origin, so their local position is world position.
            this.cb.onTransform(sel, { delta: { x: round(obj.position.x), y: round(obj.position.y), z: round(obj.position.z) }, part: sel.part });
        }
    }

    // ------------------------------------------------------------------ picking & placing
    bindPointer() {
        const el = this.renderer.domElement;
        let down = null;
        el.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            // A left-drag that does not start on the gizmo draws a selection box (select tool).
            down = { x: e.clientX, y: e.clientY, onGizmo: !!this.gizmo.axis, additive: e.shiftKey || e.ctrlKey || e.metaKey };
        });
        el.addEventListener('pointerup', (e) => {
            if (e.button !== 0 || !down) return;
            const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
            const d = down;
            down = null;
            if (this.marqueeActive) { this.finishMarquee(d, e); return; }
            if (moved || this.gizmo.dragging || this.gizmoHovered || this.framing || this.walk) return;
            this.updatePointer(e);
            if (this.tool === 'place') this.placeAtPointer();
            else if (this.tool !== 'sculpt') this.pickAtPointer(e.shiftKey || e.ctrlKey || e.metaKey);
        });
        el.addEventListener('pointermove', (e) => {
            if (this.walk) return;
            if (down && !down.onGizmo && this.tool === 'select' && !this.framing && !this.gizmo.dragging
                && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) this.drawMarquee(down, e);
            this.updatePointer(e);
            this.gizmoHovered = !!this.gizmo.axis;
            const hit = this.surfaceHit();
            if (hit) this.cb.onHover?.(hit.point);
            if (this.tool === 'place') this.updateGhost(hit);
        });
        el.addEventListener('pointerleave', () => { this.ghost.visible = false; if (this.brushRing) this.brushRing.visible = false; });
        this.bindSculpt();
        el.addEventListener('contextmenu', (e) => e.preventDefault());

        // Right-drag orbits around what is under the mouse: move the orbit point to that depth
        // along the current view line, so the view does not jump. While the right button is held,
        // WASD / Q E fly the camera (see bindArrowKeys).
        el.addEventListener('pointerdown', (e) => {
            if (e.button !== 2 || this.framing || this.walk || this.flyover) return;
            this.rightHeld = true;
            this.camAnim = null;
            this.updatePointer(e);
            const hit = this.surfaceHit();
            if (hit) {
                const d = this.camera.position.distanceTo(hit.point);
                const fwd = new THREE.Vector3();
                this.camera.getWorldDirection(fwd);
                if (d > 0.5 && d < 1500) this.orbit.target.copy(this.camera.position).addScaledVector(fwd, d);
            }
        }, true);
        const endRight = () => { if (!this.rightHeld) return; this.rightHeld = false; for (const k of ['f', 'b', 'l', 'r', 'u', 'd']) this.navKeys.delete(k); };
        window.addEventListener('pointerup', (e) => { if (e.button === 2) endRight(); });
        window.addEventListener('blur', endRight);

        // Double-click: fly to the spot under the mouse (and select the piece there, if any).
        el.addEventListener('dblclick', (e) => {
            if (this.framing || this.walk || this.flyover) return;
            this.updatePointer(e);
            const targets = [...this.objectRoot.children.filter((o) => o.userData.kind !== 'decor'), ...this.contentRoot.children];
            const hits = this.raycaster.intersectObjects(targets, true);
            const obj = hits.find((h) => h.object.userData && h.object.userData.id && !h.object.userData.locked && visibleChain(h.object));
            if (obj && this.tool === 'select') {
                const u = obj.object.userData;
                this.cb.onSelect(u.part ? { kind: u.kind, id: u.id, part: u.part } : { kind: u.kind, id: u.id }, { additive: false });
            }
            const point = obj ? obj.point : (this.surfaceHit() || {}).point;
            if (point) this.flyTo(point);
        });
    }

    // ------------------------------------------------------------------ sculpting terrain
    // Sculpt tool: hold the left button on a terrain block to raise (Shift: lower), smooth or flatten
    // it under a round brush. The block reshapes live; letting go commits one undo step.
    bindSculpt() {
        const el = this.renderer.domElement;
        this.sculptBrush = { mode: 'raise', radius: 5, strength: 0.5 };
        this.brushRing = new THREE.Mesh(new THREE.RingGeometry(0.94, 1, 64).rotateX(-Math.PI / 2),
            new THREE.MeshBasicMaterial({ color: COLORS.select, transparent: true, opacity: 0.85, depthTest: false }));
        this.brushRing.renderOrder = 10;
        this.brushRing.visible = false;
        this.scene.add(this.brushRing);
        const terrainHit = (only = null) => {
            const meshes = only ? [only] : [...this.blockMeshes.values()].filter((m) => {
                const b = this.doc && this.doc.blocks.find((x) => x.id === m.userData.id);
                return b && b.shape === 'terrain' && m.visible && !b.locked;
            });
            const hits = this.raycaster.intersectObjects(meshes, false);
            return hits[0] || null;
        };
        const dab = () => {
            const s = this.stroke;
            if (!s || !s.point) return;
            const local = s.mesh.worldToLocal(s.point.clone());
            const mode = s.shift && s.mode === 'raise' ? 'lower' : s.mode;
            s.block.heights = sculptHeights(s.block, local.x, local.z, { ...this.sculptBrush, mode, target: s.target });
            s.mesh.geometry.dispose();
            s.mesh.geometry = localBlockGeometry(s.block, this.blockTile(s.block));
            s.changed = true;
        };
        el.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || this.tool !== 'sculpt' || this.walk) return;
            this.updatePointer(e);
            const hit = terrainHit();
            if (!hit) return;
            const block = JSON.parse(JSON.stringify(this.doc.blocks.find((x) => x.id === hit.object.userData.id)));
            const local = hit.object.worldToLocal(hit.point.clone());
            this.stroke = {
                id: block.id, block, mesh: hit.object, point: hit.point.clone(), shift: e.shiftKey, mode: this.sculptBrush.mode,
                target: terrainHeightAt(block, local.x, local.z) - block.size.y / 2,
            };
            dab();
            this.stroke.timer = setInterval(dab, 50);
            el.setPointerCapture?.(e.pointerId);
        });
        el.addEventListener('pointermove', (e) => {
            if (this.tool !== 'sculpt' || this.walk) return;
            this.updatePointer(e);
            const hit = terrainHit(this.stroke ? this.stroke.mesh : null);
            if (this.stroke && hit) { this.stroke.point = hit.point.clone(); this.stroke.shift = e.shiftKey; }
            if (hit) {
                const b = this.doc.blocks.find((x) => x.id === hit.object.userData.id);
                const s = this.sculptBrush.radius * (b ? 1 : 1);
                this.brushRing.position.copy(hit.point).add(new THREE.Vector3(0, 0.05, 0));
                this.brushRing.scale.set(s, 1, s);
                this.brushRing.visible = true;
            } else this.brushRing.visible = false;
        });
        const end = () => {
            const s = this.stroke;
            if (!s) return;
            clearInterval(s.timer);
            this.stroke = null;
            if (s.changed) this.cb.onSculpt?.(s.id, s.block.heights);
        };
        el.addEventListener('pointerup', (e) => { if (e.button === 0) end(); });
        el.addEventListener('pointercancel', end);
        window.addEventListener('blur', end);
    }

    // ------------------------------------------------------------------ smooth camera moves
    /** Glide the camera and its orbit point to a new pose over ms milliseconds. */
    animateTo(position, target, ms = 380) {
        this.camAnim = {
            p0: this.camera.position.clone(), t0: this.orbit.target.clone(),
            p1: position.clone(), t1: target.clone(), start: performance.now(), ms,
        };
    }
    stepCamAnim() {
        const a = this.camAnim;
        if (!a) return;
        const k = Math.min(1, (performance.now() - a.start) / a.ms);
        const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;   // ease in-out
        this.camera.position.lerpVectors(a.p0, a.p1, e);
        this.orbit.target.lerpVectors(a.t0, a.t1, e);
        if (k >= 1) this.camAnim = null;
    }
    /** Fly towards a point, keeping the view direction, ending a comfortable distance away. */
    flyTo(point) {
        const dir = this.camera.position.clone().sub(this.orbit.target);
        if (dir.lengthSq() < 1e-6) dir.set(1, 1, 1);
        const dist = Math.min(Math.max(8, dir.length()), 30);
        this.animateTo(point.clone().addScaledVector(dir.normalize(), dist), point);
    }
    /** The surface in the middle of the view (where a new piece goes), else the orbit point. */
    viewCentrePoint() {
        this.pointer.set(0, 0);
        this.raycaster.setFromCamera(this.pointer, this.camera);
        const hit = this.surfaceHit();
        const p = hit ? hit.point : this.orbit.target;
        return { x: p.x, y: p.y, z: p.z };
    }
    /** Look at the orbit point from above, the front (-z), the side (+x) or at an angle. */
    setView(name, box) {
        const t = this.orbit.target.clone();
        let dist = this.camera.position.distanceTo(t);
        if (box) {
            t.set((box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2);
            dist = Math.max(15, Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]) * 0.75);
        }
        const dirs = {
            top: new THREE.Vector3(0, 1, 0.0001), front: new THREE.Vector3(0, 0.25, 1), side: new THREE.Vector3(1, 0.25, 0),
            angle: new THREE.Vector3(0.6, 0.55, 0.6),
        };
        const d = (dirs[name] || dirs.angle).clone().normalize();
        this.animateTo(t.clone().addScaledVector(d, dist), t);
    }
    updatePointer(e) {
        const r = this.renderer.domElement.getBoundingClientRect();
        this.pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
        this.raycaster.setFromCamera(this.pointer, this.camera);
    }
    pickAtPointer(additive = false) {
        const targets = [...this.objectRoot.children.filter((o) => o.userData.kind !== 'decor'), ...this.contentRoot.children];
        const hits = this.raycaster.intersectObjects(targets, true);
        // The raycaster also hits hidden objects; skip those and anything locked.
        const hit = hits.find((h) => h.object.userData && h.object.userData.id && !h.object.userData.locked && visibleChain(h.object));
        const u = hit && hit.object.userData;
        const sel = u ? (u.part ? { kind: u.kind, id: u.id, part: u.part } : { kind: u.kind, id: u.id }) : null;
        this.cb.onSelect(sel, { additive });
    }
    drawMarquee(down, e) {
        const r = this.container.getBoundingClientRect();
        const x0 = Math.min(down.x, e.clientX) - r.left, y0 = Math.min(down.y, e.clientY) - r.top;
        Object.assign(this.marqueeEl.style, { left: x0 + 'px', top: y0 + 'px', width: Math.abs(e.clientX - down.x) + 'px', height: Math.abs(e.clientY - down.y) + 'px' });
        this.marqueeEl.hidden = false;
        this.marqueeActive = true;
    }
    // Everything visible and unlocked whose centre falls inside the box.
    finishMarquee(down, e) {
        this.marqueeEl.hidden = true;
        this.marqueeActive = false;
        const r = this.renderer.domElement.getBoundingClientRect();
        const minX = Math.min(down.x, e.clientX) - r.left, maxX = Math.max(down.x, e.clientX) - r.left;
        const minY = Math.min(down.y, e.clientY) - r.top, maxY = Math.max(down.y, e.clientY) - r.top;
        const inside = (obj) => {
            const c = new THREE.Box3().setFromObject(obj).getCenter(new THREE.Vector3()).project(this.camera);
            if (c.z < -1 || c.z > 1) return false;
            const sx = (c.x + 1) / 2 * r.width, sy = (1 - c.y) / 2 * r.height;
            return sx >= minX && sx <= maxX && sy >= minY && sy <= maxY;
        };
        const found = [];
        for (const [id, mesh] of this.blockMeshes) if (mesh.visible && !mesh.userData.locked && inside(mesh)) found.push({ kind: 'block', id });
        for (const [id, obj] of this.modelObjects) if (obj.visible && !obj.userData.locked && inside(obj)) found.push({ kind: 'models', id });
        for (const [id, obj] of this.objectGroups) {
            const k = obj.userData.kind;
            if (!k || k === 'decor' || k === 'cameraPaths' || k === 'brCircle' || !obj.visible || obj.userData.locked) continue;
            if (inside(obj)) found.push({ kind: k, id });
        }
        this.cb.onMarquee?.(found, { additive: down.additive });
    }

    // ------------------------------------------------------------------ arrow keys move the view
    // Arrow keys slide the editor camera (and what it orbits) across the ground; Space and
    // PageUp raise it, Shift and PageDown lower it. Speed scales with how far out the camera is.
    // Shift also adds to the selection on click: holding it to Shift-click must not leave the view
    // lower, so a click while Shift is held puts the camera back where it was when Shift went
    // down, and it stays put until Shift is released.
    bindArrowKeys() {
        const keys = { arrowup: 'f', arrowdown: 'b', arrowleft: 'l', arrowright: 'r', pageup: 'u', pagedown: 'd', ' ': 'space' };
        const typing = () => /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName);
        let shiftFrom = null;
        const flyKeys = { w: 'f', s: 'b', a: 'l', d: 'r', e: 'u', q: 'd' };
        window.addEventListener('keydown', (e) => {
            if (typing() || e.ctrlKey || e.metaKey || e.altKey) return;
            // Holding the right mouse button: WASD flies, Q/E go down/up (and the editor's own
            // W/E/R/... shortcuts wait).
            const fk = this.rightHeld && !this.framing && !this.walk ? flyKeys[e.key.toLowerCase()] : null;
            if (fk) { this.navKeys.add(fk); e.preventDefault(); e.stopImmediatePropagation(); return; }
            const k = keys[e.key.toLowerCase()];
            if (k) { this.navKeys.add(k); e.preventDefault(); }
            if (e.key === 'Shift' && !e.repeat && !this.navKeys.has('shift') && !this.navKeys.has('shiftHeld')) {
                this.navKeys.add('shift');
                shiftFrom = { camera: this.camera.position.clone(), target: this.orbit.target.clone() };
            }
        });
        window.addEventListener('keyup', (e) => {
            const fk = flyKeys[e.key.toLowerCase()];
            if (fk && this.rightHeld) this.navKeys.delete(fk);
            const k = keys[e.key.toLowerCase()];
            if (k) this.navKeys.delete(k);
            // Space on a focused button would press it: the view owns Space.
            if (k === 'space' && !typing()) e.preventDefault();
            if (e.key === 'Shift') { this.navKeys.delete('shift'); this.navKeys.delete('shiftHeld'); shiftFrom = null; }
        });
        this.renderer.domElement.addEventListener('pointerdown', (e) => {
            if (!e.shiftKey || !this.navKeys.has('shift')) return;
            if (shiftFrom && !this.framing && !this.walk && !this.flyover) {
                const dy = shiftFrom.camera.y - this.camera.position.y;
                this.camera.position.y += dy;
                this.orbit.target.y += dy;
            }
            this.navKeys.delete('shift');
            this.navKeys.add('shiftHeld');
        }, true);
        window.addEventListener('blur', () => { this.navKeys.clear(); shiftFrom = null; });
    }
    stepArrowKeys(dt) {
        const k = this.navKeys;
        if (!k.size || (k.size === 1 && k.has('shiftHeld')) || (this.rightHeld && [...k].every((x) => x === 'shift' || x === 'shiftHeld'))) return;
        const fwd = new THREE.Vector3();
        this.camera.getWorldDirection(fwd);
        const look = fwd.clone();   // flying (right button held) follows where you look, up and down too
        fwd.y = 0;
        if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
        fwd.normalize();
        const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
        if (this.rightHeld) fwd.copy(look.normalize());
        const move = new THREE.Vector3();
        if (k.has('f')) move.add(fwd);
        if (k.has('b')) move.sub(fwd);
        if (k.has('r')) move.add(right);
        if (k.has('l')) move.sub(right);
        if (k.has('u') || k.has('space')) move.y += 1;
        if (k.has('d') || (k.has('shift') && !this.rightHeld)) move.y -= 1;   // flying: Shift is "faster"
        if (!move.lengthSq()) return;
        const dist = this.camera.position.distanceTo(this.orbit.target);
        let speed = Math.max(6, dist * 0.9);
        if (this.rightHeld && (k.has('shift') || k.has('shiftHeld'))) speed *= 3;
        this.camAnim = null;
        move.normalize().multiplyScalar(speed * dt);
        this.camera.position.add(move);
        this.orbit.target.add(move);
    }
    // First surface under the pointer: a block face, else the ground plane (y = 0).
    surfaceHit() {
        const hits = this.raycaster.intersectObjects(this.contentRoot.children, true);
        if (hits.length) {
            const h = hits[0];
            if (h.object.userData.kind === 'models') {
                const normal = h.face.normal.clone().transformDirection(h.object.matrixWorld);
                if (h.object.matrixWorld.determinant() < 0) normal.negate();
                return { point: h.point.clone(), normal, blockId: null };
            }
            const normal = h.face.normal.clone().transformDirection(h.object.matrixWorld);
            return { point: h.point.clone(), normal, blockId: h.object.userData.id };
        }
        const p = new THREE.Vector3();
        if (this.raycaster.ray.intersectPlane(this.groundPlane, p)) return { point: p, normal: new THREE.Vector3(0, 1, 0), blockId: null };
        return null;
    }
    // Where a new piece would go for a surface hit, snapped to the grid.
    placementFor(hit) {
        if (!hit || !this.placing) return null;
        const g = this.grid;
        const snap = (v) => Math.round(v / g) * g;
        if (this.placing.kind === 'block') {
            const size = this.placing.size;
            const n = hit.normal;
            const ax = Math.abs(n.x), ay = Math.abs(n.y), az = Math.abs(n.z);
            const p = hit.point.clone();
            // Sit the block against the face it was dropped on.
            if (ay >= ax && ay >= az) { p.x = snap(p.x); p.z = snap(p.z); p.y = hit.point.y + Math.sign(n.y || 1) * size.y / 2; }
            else if (ax >= az) { p.y = snap(p.y - size.y / 2) + size.y / 2; p.z = snap(p.z); p.x = hit.point.x + Math.sign(n.x) * size.x / 2; }
            else { p.y = snap(p.y - size.y / 2) + size.y / 2; p.x = snap(p.x); p.z = hit.point.z + Math.sign(n.z) * size.z / 2; }
            return { x: round(p.x), y: round(p.y), z: round(p.z) };
        }
        const lift = this.placing.type === 'weaponSpawns' ? 0.5 : 0.1;
        return { x: round(snap(hit.point.x)), y: round(hit.point.y + lift), z: round(snap(hit.point.z)) };
    }
    updateGhost(hit) {
        const pos = this.placementFor(hit);
        if (!pos) { this.ghost.visible = false; return; }
        if (this.placing.kind === 'block') {
            const sig = JSON.stringify(this.placing);
            if (this.ghost.userData.sig !== sig) {
                this.ghost.geometry.dispose();
                this.ghost.geometry = localBlockGeometry({ shape: this.placing.shape, size: this.placing.size, steps: 6, segments: 16, rotation: { x: 0, y: 0, z: 0 } });
                this.ghostEdges.geometry.dispose();
                this.ghostEdges.geometry = new THREE.EdgesGeometry(this.ghost.geometry, 20);
                this.ghost.userData.sig = sig;
            }
        } else if (this.ghost.userData.sig !== 'marker') {
            this.ghost.geometry.dispose();
            this.ghost.geometry = new THREE.SphereGeometry(0.4, 16, 12).translate(0, 0.4, 0);
            this.ghostEdges.geometry.dispose();
            this.ghostEdges.geometry = new THREE.BufferGeometry();
            this.ghost.userData.sig = 'marker';
        }
        this.ghost.position.set(pos.x, pos.y, pos.z);
        this.ghost.visible = true;
    }
    placeAtPointer() {
        const hit = this.surfaceHit();
        const pos = this.placementFor(hit);
        if (pos) this.cb.onPlace(pos, hit);
    }

    // ------------------------------------------------------------------ framing a camera shot
    // Look through a camera and fly it: right-drag to look, WASD to move, Q/E down/up, Shift for
    // speed, scroll to change speed. Enter saves (onSave gets the new pose), Esc cancels. The
    // editor's own shortcuts are suspended meanwhile (keys are taken in the capture phase).
    startFraming(pose, { onSave, onCancel, label } = {}) {
        this.stopFlyover();
        if (this.framing) this.endFraming(false);
        const start = pose || this.viewPose();
        this.framing = {
            yaw: start.yaw || 0, pitch: start.pitch || 0,
            keys: new Set(), speed: 15, dragging: false,
            onSave, onCancel, label,
            restore: { position: this.camera.position.clone(), target: this.orbit.target.clone() },
        };
        this.camera.position.set(start.position.x, start.position.y, start.position.z);
        this.orbit.enabled = false;
        this.gizmo.detach();
        this.selectionBox.visible = false;
        this.ghost.visible = false;
        this.renderer.domElement.focus?.();
        this.cb.onFramingChange?.(this.framing);
    }
    endFraming(save) {
        const f = this.framing;
        if (!f) return;
        const pose = this.viewPose();
        this.framing = null;
        // Keep looking where the shot looks; orbit around a point a little ahead.
        const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
        this.orbit.target.copy(this.camera.position).addScaledVector(fwd, 15);
        this.orbit.enabled = true;
        this.attachGizmo();
        this.cb.onFramingChange?.(null);
        if (save) f.onSave?.(pose); else f.onCancel?.();
    }
    stepFraming(dt) {
        const f = this.framing;
        this.camera.rotation.set(deg(f.pitch), deg(f.yaw), 0, 'YXZ');
        const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
        const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
        const move = new THREE.Vector3();
        if (f.keys.has('w')) move.add(fwd);
        if (f.keys.has('s')) move.sub(fwd);
        if (f.keys.has('d')) move.add(right);
        if (f.keys.has('a')) move.sub(right);
        if (f.keys.has('e')) move.y += 1;
        if (f.keys.has('q')) move.y -= 1;
        if (move.lengthSq() > 0) {
            const speed = f.speed * (f.keys.has('shift') ? 3 : 1);
            this.camera.position.addScaledVector(move.normalize(), speed * dt);
        }
    }
    bindFramingInput() {
        const el = this.renderer.domElement;
        window.addEventListener('keydown', (e) => {
            const f = this.framing;
            if (!f || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName)) return;
            const k = e.key.toLowerCase();
            e.stopImmediatePropagation();
            if (k === 'enter') { e.preventDefault(); this.endFraming(true); return; }
            if (k === 'escape') { e.preventDefault(); this.endFraming(false); return; }
            const arrow = { arrowup: 'w', arrowdown: 's', arrowleft: 'a', arrowright: 'd', pageup: 'e', pagedown: 'q' }[k];
            if (arrow) { e.preventDefault(); f.keys.add(arrow); }
            if ('wasdqe'.includes(k) && k.length === 1) { e.preventDefault(); f.keys.add(k); }
            if (k === 'shift') f.keys.add('shift');
        }, true);
        window.addEventListener('keyup', (e) => {
            if (!this.framing) return;
            const k = e.key.toLowerCase();
            const arrow = { arrowup: 'w', arrowdown: 's', arrowleft: 'a', arrowright: 'd', pageup: 'e', pagedown: 'q' }[k];
            this.framing.keys.delete(arrow || k);
        }, true);
        window.addEventListener('blur', () => { if (this.framing) this.framing.keys.clear(); });
        el.addEventListener('pointerdown', (e) => {
            if (!this.framing || (e.button !== 2 && e.button !== 0)) return;
            this.framing.dragging = true;
            el.setPointerCapture(e.pointerId);
        });
        el.addEventListener('pointermove', (e) => {
            const f = this.framing;
            if (!f || !f.dragging) return;
            f.yaw = (f.yaw - e.movementX * 0.15 + 360) % 360;
            f.pitch = Math.max(-89, Math.min(89, f.pitch - e.movementY * 0.15));
        });
        el.addEventListener('pointerup', (e) => {
            if (!this.framing) return;
            this.framing.dragging = false;
            try { el.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
        });
        el.addEventListener('wheel', (e) => {
            if (!this.framing) return;
            e.preventDefault();
            this.framing.speed = Math.max(2, Math.min(120, this.framing.speed * (e.deltaY > 0 ? 0.85 : 1.18)));
            this.cb.onFramingChange?.(this.framing);
        }, { passive: false });
    }

    // ------------------------------------------------------------------ walk test
    // Play the map in first person with ev.io's movement (src/model/walk.js), at the game's 20
    // ticks a second, drawn smoothly in between. The view shows only what the game shows.
    // start: { position, yaw, spawnIndex? }. spawns: the map's player spawns, for respawning.
    startWalk(doc, start, { spawns = [], onExit } = {}) {
        this.stopFlyover();
        if (this.framing) this.endFraming(false);
        if (this.walk) this.endWalk();
        const world = buildWalkWorld(doc);
        const player = newPlayer(start.position, start.yaw || 0);
        const invisibleWalls = this.contentRoot.children.filter((m) => m.userData.invisible);
        const hide = [this.gridHelper, this.killPlane, this.gizmo, this.selectionBox, ...this.extraBoxes, this.ghost, this.objectRoot, ...invisibleWalls];
        this.walk = {
            world, player, prev: { ...player.pos }, acc: 0, keys: new Set(), jump: false,
            yaw: start.yaw || 0, pitch: 0, eye: PLAYER.EYE, spawns, spawnIndex: start.spawnIndex ?? -1, start,
            onExit, locked: false, paused: false, hudAt: 0, falls: 0, dragging: false,
            hidden: hide.map((o) => [o, o.visible]),
            restore: { position: this.camera.position.clone(), target: this.orbit.target.clone(), workLight: this.ambient.intensity },
        };
        for (const o of hide) o.visible = false;
        this.marqueeEl.hidden = true;
        this.ambient.intensity = 0;
        this.orbit.enabled = false;
        this.navKeys.clear();
        this.lockPointer();
        this.cb.onWalkChange?.(this.walkInfo());
    }
    endWalk() {
        const w = this.walk;
        if (!w) return;
        this.walk = null;
        for (const [o, v] of w.hidden) o.visible = v;
        this.ambient.intensity = w.restore.workLight;
        this.camera.position.copy(w.restore.position);
        this.orbit.target.copy(w.restore.target);
        this.camera.lookAt(this.orbit.target);
        this.orbit.enabled = true;
        if (document.pointerLockElement === this.renderer.domElement) document.exitPointerLock?.();
        this.attachGizmo();
        this.cb.onWalkChange?.(null);
        w.onExit?.();
    }
    lockPointer() {
        const el = this.renderer.domElement;
        try {
            const p = el.requestPointerLock?.();
            if (p && p.catch) p.catch(() => { /* no pointer lock (e.g. headless): drag to look */ });
        } catch { /* drag to look */ }
    }
    respawnWalk(next = true) {
        const w = this.walk;
        let pose = w.start;
        if (w.spawns.length) {
            w.spawnIndex = next ? (w.spawnIndex + 1) % w.spawns.length : Math.max(0, w.spawnIndex);
            pose = w.spawns[w.spawnIndex];
        }
        w.player = newPlayer(pose.position, pose.yaw || 0);
        w.prev = { ...w.player.pos };
        w.yaw = pose.yaw || 0; w.pitch = 0; w.acc = 0;
    }
    stepWalk(dt) {
        const w = this.walk, T = 1 / PLAYER.TICK_RATE;
        if (!w.paused) {
            w.acc = Math.min(w.acc + dt, T * 5);
            while (w.acc >= T) {
                w.acc -= T;
                w.prev = { ...w.player.pos };
                const k = w.keys;
                const ev = stepPlayer(w.world, w.player, {
                    forward: k.has('w'), back: k.has('s'), left: k.has('a'), right: k.has('d'),
                    sprint: k.has('shift'), crouch: k.has('c'), jump: w.jump, yaw: w.yaw,
                });
                w.jump = false;
                if (ev.teleported) { w.yaw = w.player.yaw; w.prev = { ...w.player.pos }; this.cb.onWalkEvent?.('teleported'); }
                if (ev.died) { w.falls++; this.respawnWalk(false); this.cb.onWalkEvent?.('fell'); }
            }
        }
        const a = w.paused ? 1 : w.acc / T, p = w.player;
        const eyeTarget = p.crouching ? PLAYER.EYE_CROUCH : PLAYER.EYE;
        w.eye += (eyeTarget - w.eye) * Math.min(1, dt * 12);
        this.camera.position.set(lerp(w.prev.x, p.pos.x, a), lerp(w.prev.y, p.pos.y, a) + w.eye, lerp(w.prev.z, p.pos.z, a));
        this.camera.rotation.set(deg(w.pitch), deg(w.yaw), 0, 'YXZ');
        const now = performance.now();
        if (now - w.hudAt > 100) { w.hudAt = now; this.cb.onWalkChange?.(this.walkInfo()); }
    }
    walkInfo() {
        const w = this.walk, p = w.player;
        return {
            speed: Math.hypot(p.vel.x, p.vel.z) * PLAYER.TICK_RATE, height: p.pos.y, grounded: p.grounded,
            jumpsLeft: p.grounded ? PLAYER.MAX_JUMPS : PLAYER.MAX_JUMPS - p.jumps, sprinting: p.sprinting, crouching: p.crouching,
            locked: w.locked, paused: w.paused, falls: w.falls,
            spawn: w.spawns.length ? (Math.max(0, w.spawnIndex) + 1) + ' of ' + w.spawns.length : null,
        };
    }
    bindWalkInput() {
        const el = this.renderer.domElement;
        const MAP = { w: 'w', arrowup: 'w', s: 's', arrowdown: 's', a: 'a', arrowleft: 'a', d: 'd', arrowright: 'd', shift: 'shift', c: 'c' };
        window.addEventListener('keydown', (e) => {
            const w = this.walk;
            if (!w || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName)) return;
            e.stopImmediatePropagation();
            const k = e.key.toLowerCase();
            if (k === 'escape') { e.preventDefault(); this.endWalk(); return; }
            if (e.ctrlKey || e.metaKey) return;   // leave browser shortcuts alone
            e.preventDefault();
            if (k === ' ' && !e.repeat) w.jump = true;
            else if (k === 'r' && !e.repeat) { this.respawnWalk(true); this.cb.onWalkEvent?.('respawned'); }
            else if (MAP[k]) w.keys.add(MAP[k]);
        }, true);
        window.addEventListener('keyup', (e) => {
            if (!this.walk) return;
            const k = MAP[e.key.toLowerCase()];
            if (k) this.walk.keys.delete(k);
        }, true);
        window.addEventListener('blur', () => { if (this.walk) this.walk.keys.clear(); });
        document.addEventListener('pointerlockchange', () => {
            const w = this.walk;
            if (!w) return;
            const locked = document.pointerLockElement === el;
            // Esc releases the pointer first (the browser keeps that Esc to itself): pause, and let a
            // click resume or a second Esc leave.
            if (w.locked && !locked) { w.paused = true; w.keys.clear(); }
            if (locked) w.paused = false;
            w.locked = locked;
            this.cb.onWalkChange?.(this.walkInfo());
        });
        const look = (dx, dy) => {
            const w = this.walk;
            w.yaw = ((w.yaw - dx * 0.12) % 360 + 360) % 360;
            w.pitch = Math.max(-89, Math.min(89, w.pitch - dy * 0.12));
        };
        document.addEventListener('mousemove', (e) => {
            const w = this.walk;
            if (w && w.locked && document.pointerLockElement === el) look(e.movementX, e.movementY);
        });
        el.addEventListener('pointerdown', (e) => {
            const w = this.walk;
            if (!w || w.locked) return;
            if (w.paused) { this.lockPointer(); return; }
            w.dragging = true;           // no pointer lock: drag to look
            el.setPointerCapture?.(e.pointerId);
            this.lockPointer();
        });
        el.addEventListener('pointermove', (e) => {
            const w = this.walk;
            if (w && !w.locked && w.dragging) look(e.movementX, e.movementY);
        });
        el.addEventListener('pointerup', (e) => {
            if (!this.walk) return;
            this.walk.dragging = false;
            try { el.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
        });
    }

    // ------------------------------------------------------------------ still images
    // Render the map (without editor-only helpers) to a canvas of the given size, from `pose`
    // ({ position, yaw, pitch }, the camera-path convention) or, when omitted, the current view.
    // `supersample` renders larger and scales down, which keeps small images crisp.
    renderStill(width, height, pose = null, supersample = 1) {
        const w = Math.round(width * supersample), h = Math.round(height * supersample);
        const cam = new THREE.PerspectiveCamera(this.camera.fov, w / h, 0.1, this.camera.far);
        if (pose) {
            cam.position.set(pose.position.x, pose.position.y, pose.position.z);
            cam.rotation.set(deg(pose.pitch || 0), deg(pose.yaw || 0), 0, 'YXZ');
        } else {
            cam.position.copy(this.camera.position);
            cam.quaternion.copy(this.camera.quaternion);
        }
        cam.updateMatrixWorld();

        const invisibleWalls = this.contentRoot.children.filter((m) => m.userData.invisible);
        const helpers = [this.gridHelper, this.killPlane, this.gizmo, this.selectionBox, ...this.extraBoxes, this.ghost, this.objectRoot, ...invisibleWalls];
        const workLight = this.ambient.intensity;
        this.ambient.intensity = 0;
        const wasVisible = helpers.map((o) => o.visible);
        helpers.forEach((o) => { o.visible = false; });
        const skyPos = this.sky.position.clone();
        this.sky.position.copy(cam.position);
        const target = new THREE.WebGLRenderTarget(w, h, { samples: 4, colorSpace: THREE.SRGBColorSpace });
        const pixels = new Uint8Array(w * h * 4);
        try {
            this.renderer.setRenderTarget(target);
            this.renderer.render(this.scene, cam);
            this.renderer.readRenderTargetPixels(target, 0, 0, w, h, pixels);
        } finally {
            this.renderer.setRenderTarget(null);
            target.dispose();
            helpers.forEach((o, i) => { o.visible = wasVisible[i]; });
            this.ambient.intensity = workLight;
            this.sky.position.copy(skyPos);
        }

        // WebGL rows run bottom-up; canvas rows top-down.
        const full = document.createElement('canvas');
        full.width = w; full.height = h;
        const fctx = full.getContext('2d');
        const img = fctx.createImageData(w, h);
        const row = w * 4;
        for (let y = 0; y < h; y++) img.data.set(pixels.subarray((h - 1 - y) * row, (h - y) * row), y * row);
        fctx.putImageData(img, 0, 0);
        if (supersample === 1) return full;
        const out = document.createElement('canvas');
        out.width = width; out.height = height;
        const octx = out.getContext('2d');
        octx.imageSmoothingEnabled = true;
        octx.imageSmoothingQuality = 'high';
        octx.drawImage(full, 0, 0, width, height);
        return out;
    }

    // ------------------------------------------------------------------ camera helpers
    viewPose() {
        const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
        return { position: { x: round(this.camera.position.x), y: round(this.camera.position.y), z: round(this.camera.position.z) }, yaw: round(((rad(e.y) % 360) + 360) % 360), pitch: round(rad(e.x)) };
    }
    frameSelection() {
        const obj = this.selectedObject3D();
        if (!obj) return;
        const box = new THREE.Box3().setFromObject(obj);
        const c = box.getCenter(new THREE.Vector3());
        const r = Math.max(3, box.getSize(new THREE.Vector3()).length());
        const dir = this.camera.position.clone().sub(this.orbit.target).normalize();
        this.animateTo(c.clone().addScaledVector(dir, r * 1.4), c);
    }
    /** Point the view at a box ({ min, max } arrays) so all of it is in sight. */
    frameBox(box) {
        if (!box) return;
        const c = new THREE.Vector3((box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2);
        const r = Math.max(10, Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]) / 2);
        const pos = c.clone().add(new THREE.Vector3(0.6, 0.55, 0.6).normalize().multiplyScalar(r * 1.15));
        if (this._booted) { this.animateTo(pos, c); return; }
        this._booted = true;   // the first framing (on load) is instant
        this.orbit.target.copy(c);
        this.camera.position.copy(pos);
        this.camera.lookAt(c);
    }
    // Play one camera path, or several in a row (the menu loop: each path once, in order).
    playFlyover(paths) {
        const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
        if (!list.length) return;
        this.flyover = { paths: list, index: 0, path: list[0], t: 0, last: performance.now() };
        this.orbit.enabled = false;
        this.cb.onFlyover?.(0, list.length);
    }
    stopFlyover() {
        if (!this.flyover) return;
        this.flyover = null;
        this.orbit.enabled = true;
    }
    stepFlyover() {
        const f = this.flyover, now = performance.now();
        f.t += (now - f.last) / 1000; f.last = now;
        const k = Math.min(1, f.t / Math.max(1, f.path.seconds || 20));
        const a = f.path.start, b = f.path.end;
        this.camera.position.set(lerp(a.position.x, b.position.x, k), lerp(a.position.y, b.position.y, k), lerp(a.position.z, b.position.z, k));
        const qa = new THREE.Quaternion().setFromEuler(new THREE.Euler(deg(a.pitch), deg(a.yaw), 0, 'YXZ'));
        const qb = new THREE.Quaternion().setFromEuler(new THREE.Euler(deg(b.pitch), deg(b.yaw), 0, 'YXZ'));
        this.camera.quaternion.copy(qa.slerp(qb, k));
        if (k >= 1) {
            if (f.index + 1 < f.paths.length) {
                f.index += 1; f.path = f.paths[f.index]; f.t = 0;
                this.cb.onFlyover?.(f.index, f.paths.length);
            } else { this.stopFlyover(); this.cb.onFlyoverEnd?.(); }
        }
    }
}

// ------------------------------------------------------------------ helpers
const round = (v) => Math.round(v * 1000) / 1000;
const visibleChain = (o) => { for (let x = o; x; x = x.parent) if (!x.visible) return false; return true; };
const lerp = (a, b, k) => a + (b - a) * k;

function localBlockGeometry(block, tile = 0) {
    const g = new THREE.BufferGeometry();
    if (tile) {
        // Same UVs as the export (world-space box mapping), on the block's local geometry.
        const { positions, normals } = buildBlockTriangles(block);
        const uv = worldUVs(positions, normals, tile);
        const m = rotationMatrix(block.rotation), t = block.position;
        const lp = new Float32Array(positions.length), ln = new Float32Array(normals.length);
        for (let i = 0; i < positions.length; i += 3) {
            const x = positions[i] - t.x, y = positions[i + 1] - t.y, z = positions[i + 2] - t.z;
            lp[i] = m[0] * x + m[3] * y + m[6] * z; lp[i + 1] = m[1] * x + m[4] * y + m[7] * z; lp[i + 2] = m[2] * x + m[5] * y + m[8] * z;
            const a = normals[i], b = normals[i + 1], c = normals[i + 2];
            ln[i] = m[0] * a + m[3] * b + m[6] * c; ln[i + 1] = m[1] * a + m[4] * b + m[7] * c; ln[i + 2] = m[2] * a + m[5] * b + m[8] * c;
        }
        g.setAttribute('position', new THREE.BufferAttribute(lp, 3));
        g.setAttribute('normal', new THREE.BufferAttribute(ln, 3));
        g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    } else {
        const local = { ...block, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 } };
        const { positions, normals } = buildBlockTriangles(local);
        g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    }
    g.computeBoundingSphere();
    return g;
}

function makeSkyDome() {
    const mat = new THREE.ShaderMaterial({
        uniforms: { top: { value: new THREE.Color('#4db4ff') }, horizon: { value: new THREE.Color('#bfd1ff') }, bottom: { value: new THREE.Color('#bce1ff') } },
        vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        fragmentShader: 'uniform vec3 top; uniform vec3 horizon; uniform vec3 bottom; varying vec3 vDir; void main(){ float t = normalize(vDir).y; vec3 c = t < 0.0 ? mix(horizon, bottom, -t) : mix(horizon, top, t); gl_FragColor = vec4(c, 1.0); }',
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
    });
    const m = new THREE.Mesh(new THREE.SphereGeometry(900, 32, 16), mat);
    m.renderOrder = -1;
    m.frustumCulled = false;
    return m;
}

function arrow(color, length = 1.6) {
    const g = new THREE.Group();
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, length, 8), new THREE.MeshBasicMaterial({ color }));
    shaft.rotation.x = Math.PI / 2; shaft.position.z = -length / 2;
    const head = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.45, 12), new THREE.MeshBasicMaterial({ color }));
    head.rotation.x = -Math.PI / 2; head.position.z = -length;
    g.add(shaft, head);
    return g;   // points along -z: the direction a player faces at yaw 0
}

function markerSpawn(s) {
    const color = s.team === 'team1' ? COLORS.team1 : s.team === 'team2' ? COLORS.team2 : COLORS.spawn;
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.4, 1.0, 4, 12), new THREE.MeshLambertMaterial({ color, emissive: color, emissiveIntensity: 0.35 }));
    body.position.y = 0.9;
    const dir = arrow(color);
    dir.position.y = 0.9;
    dir.rotation.y = deg(s.yaw || 0);
    g.add(body, dir);
    g.position.set(s.position.x, s.position.y, s.position.z);
    return g;
}

function markerSphere(p, color, r) {
    const g = new THREE.Group();
    const m = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), new THREE.MeshLambertMaterial({ color, emissive: color, emissiveIntensity: 0.4 }));
    m.position.y = r;
    g.add(m);
    g.position.set(p.x, p.y, p.z);
    return g;
}

function markerTeleporter(t) {
    const g = new THREE.Group();
    const ring = new THREE.Mesh(new THREE.TorusGeometry(t.radius || 1.5, 0.08, 8, 40), new THREE.MeshBasicMaterial({ color: COLORS.teleport }));
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.05;
    const pad = new THREE.Mesh(new THREE.CylinderGeometry(t.radius || 1.5, t.radius || 1.5, 0.08, 32), new THREE.MeshBasicMaterial({ color: COLORS.teleport, transparent: true, opacity: 0.25 }));
    const dir = arrow(COLORS.teleport, 1.4);
    dir.position.y = 0.6;
    dir.rotation.y = deg(t.yaw || 0);
    g.add(ring, pad, dir);
    g.position.set(t.position.x, t.position.y, t.position.z);
    return g;
}

function markerCameraPath(c) {
    const g = new THREE.Group();
    const mk = (pose, color) => {
        const cam = new THREE.Group();
        const box = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.6, 1.0), new THREE.MeshBasicMaterial({ color }));
        const lens = new THREE.Mesh(new THREE.ConeGeometry(0.45, 0.8, 4, 1, true), new THREE.MeshBasicMaterial({ color, wireframe: true }));
        lens.rotation.x = Math.PI / 2; lens.position.z = -0.8;
        cam.add(box, lens);
        cam.position.set(pose.position.x, pose.position.y, pose.position.z);
        cam.rotation.set(deg(pose.pitch), deg(pose.yaw), 0, 'YXZ');
        return cam;
    };
    const startCam = mk(c.start, COLORS.camera), endCam = mk(c.end, 0x2a7f99);
    startCam.userData.part = 'start';
    endCam.userData.part = 'end';
    g.add(startCam, endCam);
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(c.start.position.x, c.start.position.y, c.start.position.z), new THREE.Vector3(c.end.position.x, c.end.position.y, c.end.position.z)]), new THREE.LineBasicMaterial({ color: COLORS.camera }));
    g.add(line);
    return g;
}

function markerFlag(f) {
    const color = f.team === 'team2' ? COLORS.team2 : COLORS.team1;
    const g = new THREE.Group();
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 3, 8), new THREE.MeshLambertMaterial({ color: 0xdddddd }));
    pole.position.y = 1.5;
    const cloth = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.8, 0.05), new THREE.MeshLambertMaterial({ color, emissive: color, emissiveIntensity: 0.4 }));
    cloth.position.set(0.6, 2.5, 0);
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 1.0, 0.15, 24), new THREE.MeshLambertMaterial({ color, emissive: color, emissiveIntensity: 0.25 }));
    base.position.y = 0.08;
    g.add(pole, cloth, base);
    g.position.set(f.position.x, f.position.y, f.position.z);
    return g;
}

function markerBombSite(b) {
    const g = new THREE.Group();
    const r = Math.max(0.5, b.radius ?? 1);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(r, 0.1, 8, 40), new THREE.MeshBasicMaterial({ color: COLORS.bomb }));
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.06;
    // The plant range (16 m, the game's BOMB_PLANT_DISTANCE), faint.
    const pts = [];
    for (let i = 0; i <= 64; i++) { const a = (i / 64) * Math.PI * 2; pts.push(new THREE.Vector3(Math.cos(a) * 16, 0.05, Math.sin(a) * 16)); }
    const range = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: COLORS.bomb, transparent: true, opacity: 0.35 }));
    const core = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.5, 0.5), new THREE.MeshLambertMaterial({ color: COLORS.bomb, emissive: COLORS.bomb, emissiveIntensity: 0.4 }));
    core.position.y = 0.3;
    g.add(ring, range, core);
    g.position.set(b.position.x, b.position.y, b.position.z);
    return g;
}

function markerCircle(c) {
    const g = new THREE.Group();
    const pts = [];
    for (let i = 0; i <= 96; i++) { const a = (i / 96) * Math.PI * 2; pts.push(new THREE.Vector3(Math.cos(a) * c.radius, 0, Math.sin(a) * c.radius)); }
    g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: COLORS.br })));
    g.add(new THREE.Mesh(new THREE.SphereGeometry(0.6, 12, 8), new THREE.MeshBasicMaterial({ color: COLORS.br })));
    g.position.set(c.position.x, c.position.y, c.position.z);
    return g;
}

export { hexToRgb, cameraForward };
