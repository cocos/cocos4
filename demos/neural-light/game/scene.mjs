// Coarse transport geometry for the central aisle of the textured Sponza
// render mesh. The renderer keeps the original glTF geometry and materials.
const stone = [0.58, 0.46, 0.32];
const floor = [0.43, 0.31, 0.21];
const bayX = [-7.76, -4.74, -1.95, 0.96, 3.76, 6.66];
const curtainColors = [[0.37, 0.057, 0.044], [0.046, 0.105, 0.24], [0.27, 0.064, 0.041]];
const probeX = [-7.35, -5.30, -3.15, -0.95, 1.15, 3.25, 5.35, 7.35];
const floorProbes = probeX.flatMap((x) => [-1.05, 0.1, 0.95].map((z) => ({
    position: [x, 0.09, z], normal: [0, 1, 0],
})));
const sideProbes = probeX.flatMap((x) => [-1, 1].flatMap((side) => [1.15, 3.55].map((y) => ({
    position: [x, y, 1.68 * side - 0.23], normal: [0, 0, -side],
}))));
const archProbes = [-6.2, -2.1, 2.1, 6.1].map((x) => ({
    position: [x, 6.6, 0], normal: [0, -1, 0],
}));

export const gameGeometry = {
    lightDomain: { min: [-6.65, 1.18, -1.15], max: [6.0, 3.65, 1.0] },
    probes: [...floorProbes, ...sideProbes, ...archProbes],
    boxes: bayX.flatMap((x) => [-1.81, 1.27].map((z) => ({
        min: [x - 0.24, 0.01, z - 0.24], max: [x + 0.24, 3.15, z + 0.24], albedo: stone,
    }))),
    surfaces: [
        { origin: [-11.1, -0.02, -4.6], u: [21.2, 0, 0], v: [0, 0, 8.7], normal: [0, 1, 0], albedo: floor },
        { origin: [-11.1, 0, -4.6], u: [21.2, 0, 0], v: [0, 7.8, 0], normal: [0, 0, 1], albedo: stone },
        { origin: [-11.1, 0, 4.1], u: [21.2, 0, 0], v: [0, 7.8, 0], normal: [0, 0, -1], albedo: stone },
        { origin: [-11.1, 0, -4.6], u: [0, 0, 8.7], v: [0, 7.8, 0], normal: [1, 0, 0], albedo: stone },
        { origin: [10.1, 0, -4.6], u: [0, 0, 8.7], v: [0, 7.8, 0], normal: [-1, 0, 0], albedo: stone },
        ...[-7.57, -4.62, -1.64, 1.29, 4.26].flatMap((x, index) => [-2.23, 1.61].map((z, side) => ({
            origin: [x, 0.05, z], u: [2.3, 0, 0], v: [0, 2.2, 0], normal: [0, 0, side ? -1 : 1],
            albedo: curtainColors[(index + side) % curtainColors.length],
        }))),
    ],
};

export const sponzaAttribution = 'Sponza Scene by kevin.kayu, CC BY 4.0. Base-color textures resized for this demo.';

const generated = new URL('./assets/generated/', import.meta.url);
const directOnly = (mode) => mode === 1 || mode === 'direct';
const indirectOnly = (mode) => mode === 2 || mode === 'indirect';
const linearToSrgb = (value) => value <= 0.0031308
    ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
const degrees = 180 / Math.PI;
const ambientIlluminance = 2000;
const indirectDisplayGain = 48;

function sampleWeights(position, count = gameGeometry.probes.length) {
    const distances = [];
    for (let index = 0; index < count; index++) {
        const probe = gameGeometry.probes[index].position;
        const dx = position[0] - probe[0];
        const dy = position[1] - probe[1];
        const dz = position[2] - probe[2];
        distances.push({ index, distance: dx * dx + dy * dy + dz * dz });
    }
    const nearest = distances.sort((a, b) => a.distance - b.distance).slice(0, 4);
    const sum = nearest.reduce((total, probe) => total + 1 / (probe.distance + 0.16), 0);
    return nearest.map(({ index, distance }) => ({
        index, weight: 1 / ((distance + 0.16) * sum),
    }));
}

function interpolate(values, weights, result) {
    result[0] = 0; result[1] = 0; result[2] = 0;
    for (const { index, weight } of weights) {
        const first = index * 3;
        result[0] += values[first] * weight;
        result[1] += values[first + 1] * weight;
        result[2] += values[first + 2] * weight;
    }
}

async function fetchScene() {
    const [manifest, geometry] = await Promise.all([
        fetch(new URL('scene.json', generated)), fetch(new URL('geometry.bin', generated)),
    ]);
    if (!manifest.ok || !geometry.ok) {
        throw new Error('找不到 Sponza 场景产物。请先运行 python3 demos/neural-light/game/assets/pack-sponza.py。');
    }
    const info = await manifest.json();
    if (info.version !== 1) throw new Error('Sponza geometry manifest version does not match.');
    return { info, buffer: await geometry.arrayBuffer() };
}

async function loadSponzaTexture(cc, asset) {
    if (!asset) return null;
    const image = new Image();
    image.src = new URL(asset, generated).href;
    await image.decode();
    const texture = new cc.Texture2D();
    texture.image = new cc.ImageAsset(image);
    const repeat = cc.Texture2D.WrapMode.REPEAT;
    texture.setWrapMode(repeat, repeat);
    return texture;
}

function makeMaterial(cc, config, texture = null) {
    const material = new cc.Material();
    const states = config.doubleSided ? { rasterizerState: { cullMode: cc.gfx.CullMode.NONE } } : undefined;
    material.initialize({
        effectName: 'builtin-standard',
        defines: {
            USE_ALBEDO_MAP: !!texture,
            USE_EMISSIVE_MAP: !!texture,
            USE_ALPHA_TEST: config.masked || false,
            ALPHA_TEST_CHANNEL: 'a',
        },
        states,
    });
    const [r, g, b, alpha = 1] = config.baseColor;
    material.setProperty('mainColor', new cc.Vec4(linearToSrgb(r), linearToSrgb(g), linearToSrgb(b), alpha));
    material.setProperty('roughness', config.roughness ?? 0.86);
    material.setProperty('metallic', config.metallic ?? 0);
    material.setProperty('specularIntensity', config.specular ?? 0.28);
    material.setProperty('emissive', new cc.Vec4(1, 1, 1, 1));
    material.setProperty('emissiveScale', new cc.Vec3(0, 0, 0));
    if (texture) {
        material.setProperty('mainTexture', texture);
        material.setProperty('emissiveMap', texture);
    }
    if (config.masked) material.setProperty('alphaThreshold', config.cutoff);
    return material;
}

function nodeAt(cc, parent, name, position = [0, 0, 0]) {
    const node = new cc.Node(name);
    node.setPosition(...position);
    parent.addChild(node);
    return node;
}

function renderMesh(cc, node, mesh, material) {
    const renderer = node.addComponent(cc.MeshRenderer);
    renderer.mesh = mesh;
    renderer.setMaterial(material, 0);
    return renderer;
}

function buildKnight(cc, scene, box, ball) {
    const root = nodeAt(cc, scene, 'Walkable knight', [2.3, 0, 0.38]);
    const body = nodeAt(cc, root, 'Knight rig');
    const effects = [];
    function palette(baseColor, metallic = 0, roughness = 0.66) {
        const material = makeMaterial(cc, { baseColor, metallic, roughness, specular: metallic ? 0.66 : 0.3 });
        effects.push({ material, baseColor, scale: new cc.Vec3() });
        return material;
    }
    const plate = palette([0.34, 0.38, 0.43], 0.28, 0.36);
    const darkSteel = palette([0.071, 0.09, 0.11], 0.25, 0.43);
    const gold = palette([0.67, 0.35, 0.064], 0.36, 0.44);
    const cloth = palette([0.41, 0.043, 0.037]);
    const leather = palette([0.11, 0.055, 0.033]);
    const blade = palette([0.65, 0.70, 0.73], 0.48, 0.29);
    function part(parent, name, position, scale, material, mesh = box) {
        const node = nodeAt(cc, parent, name, position);
        node.setScale(...scale);
        renderMesh(cc, node, mesh, material);
        return node;
    }
    part(body, 'Armor core', [0, 0.91, 0], [0.50, 0.52, 0.31], plate, ball);
    part(body, 'Breastplate', [0, 0.99, 0.10], [0.45, 0.38, 0.21], plate, ball);
    part(body, 'Tabard', [0, 0.75, 0.17], [0.25, 0.45, 0.04], cloth);
    part(body, 'Belt', [0, 0.78, 0.10], [0.46, 0.08, 0.25], leather);
    part(body, 'Buckle', [0, 0.78, 0.241], [0.10, 0.08, 0.025], gold);
    part(body, 'Cloak', [0, 0.93, -0.185], [0.43, 0.68, 0.055], cloth).setRotationFromEuler(9, 0, 0);
    part(body, 'Neck guard', [0, 1.225, 0], [0.27, 0.12, 0.20], darkSteel, ball);
    part(body, 'Helmet', [0, 1.391, 0.02], [0.37, 0.36, 0.33], plate, ball);
    part(body, 'Visor plate', [0, 1.38, 0.174], [0.30, 0.105, 0.06], darkSteel);
    part(body, 'Visor trim', [0, 1.33, 0.208], [0.22, 0.025, 0.018], gold);
    part(body, 'Crest', [0, 1.59, -0.025], [0.083, 0.125, 0.29], cloth, ball);
    const arms = [-1, 1].map((side) => {
        const pivot = nodeAt(cc, body, 'Shoulder', [side * 0.25, 1.09, 0]);
        part(pivot, 'Pauldron', [side * 0.047, -0.018, 0.03], [0.245, 0.211, 0.24], plate, ball);
        part(pivot, 'Sleeve', [side * 0.072, -0.15, 0], [0.147, 0.21, 0.15], darkSteel, ball);
        part(pivot, 'Gauntlet', [side * 0.075, -0.31, 0.043], [0.165, 0.22, 0.15], plate, ball);
        if (side === -1) {
            part(pivot, 'Sword blade', [-0.086, -0.558, 0.126], [0.062, 0.61, 0.028], blade).setRotationFromEuler(-11, 0, -12);
            part(pivot, 'Sword hilt', [-0.119, -0.35, 0.122], [0.20, 0.055, 0.055], gold);
        } else {
            part(pivot, 'Shield rim', [0.108, -0.25, 0.14], [0.34, 0.42, 0.085], gold, ball);
            part(pivot, 'Shield face', [0.108, -0.25, 0.184], [0.298, 0.36, 0.05], cloth, ball);
            part(pivot, 'Shield boss', [0.108, -0.25, 0.213], [0.108, 0.112, 0.04], plate, ball);
        }
        return pivot;
    });
    const legs = [-1, 1].map((side) => {
        const pivot = nodeAt(cc, body, 'Hip joint', [side * 0.115, 0.66, 0]);
        part(pivot, 'Leg armor', [0, -0.23, 0], [0.18, 0.47, 0.19], darkSteel, ball);
        part(pivot, 'Kneecap', [0, -0.25, 0.097], [0.16, 0.19, 0.11], plate, ball);
        part(pivot, 'Boot', [0, -0.55, 0.039], [0.19, 0.215, 0.28], leather, ball);
        return pivot;
    });
    return { root, body, effects, arms, legs };
}

/** Render the original Sponza geometry using the public Cocos scene APIs. */
export async function createGameScene(cc) {
    const { info, buffer } = await fetchScene();
    const textures = await Promise.all(info.materials.map(({ texture }) => loadSponzaTexture(cc, texture)));
    const scene = new cc.Scene('Neural Light — Sponza');
    // Small, fixed environment illumination keeps the distant hall legible.
    // The indirect-only display switches it off.
    scene.globals.ambient.skyIllum = ambientIlluminance;
    const hall = nodeAt(cc, scene, 'Sponza Scene · kevin.kayu');
    const createMesh = cc.utils.MeshUtils.createMesh;
    const surfaceEffects = [];
    const materials = new Map();
    const floats = ([byteOffset, length]) => new Float32Array(buffer, byteOffset, length);
    for (const part of info.primitives) {
        const config = info.materials[part.material];
        const weights = sampleWeights(part.center);
        const key = `${part.material}/${weights[0].index}`;
        let material = materials.get(key);
        if (!material) {
            material = makeMaterial(cc, config, textures[part.material]);
            materials.set(key, material);
            surfaceEffects.push({ material, weights, baseColor: config.baseColor, scale: new cc.Vec3() });
        }
        const mesh = createMesh({
            positions: floats(part.positions),
            normals: floats(part.normals),
            uvs: floats(part.uvs),
            indices: new Uint32Array(buffer, ...part.indices),
        }, undefined, { calculateBounds: true });
        renderMesh(cc, nodeAt(cc, hall, `Sponza ${part.name}`), mesh, material);
    }
    const box = createMesh(cc.primitives.box());
    const ball = createMesh(cc.primitives.sphere(0.5, { segments: 16 }));
    const knight = buildKnight(cc, scene, box, ball);

    const cameraNode = nodeAt(cc, scene, 'Nave camera');
    const camera = cameraNode.addComponent(cc.Camera);
    camera.clearColor = new cc.Color(23, 28, 39, 255);
    camera.fov = 52;
    camera.near = 0.08;
    camera.far = 80;
    const look = new cc.Vec3();
    function setCamera({ yaw = 0, pitch = 0, distance = 0, position = [7.25, 2.10, 0.46] } = {}) {
        const dx = -Math.cos(yaw) * Math.cos(pitch);
        const dy = Math.sin(pitch);
        const dz = Math.sin(yaw) * Math.cos(pitch);
        const [x, y, z] = position;
        cameraNode.setPosition(x - dx * distance, y - dy * distance, z - dz * distance);
        look.set(x + dx, y + dy, z + dz);
        cameraNode.lookAt(look);
    }
    setCamera();

    const lightNode = nodeAt(cc, scene, 'Movable sphere light');
    const light = lightNode.addComponent(cc.SphereLight);
    light.range = 27;
    const lamp = nodeAt(cc, lightNode, 'Visible lantern');
    const lampMaterial = new cc.Material();
    lampMaterial.initialize({ effectName: 'builtin-unlit' });
    renderMesh(cc, lamp, ball, lampMaterial);
    const lampColor = new cc.Color();
    function setLight({ position, color, intensity, radius = 0.19, mode = 0 }) {
        lightNode.setPosition(...position);
        light.size = radius;
        light.enabled = !indirectOnly(mode);
        const rgb = color.map((channel) => Math.round(255 * linearToSrgb(Math.min(1, Math.max(0, channel)))));
        lampColor.set(rgb[0], rgb[1], rgb[2], 255);
        light.color = lampColor;
        light.luminousFlux = 4400 * intensity;
        lampMaterial.setProperty('mainColor', lampColor);
        lamp.setScale(radius * 2, radius * 2, radius * 2);
        lamp.active = !indirectOnly(mode);
    }

    const actorPosition = [2.3, 0, 0.38];
    function setActor({ position, yaw = 0, walkTime = 0, walking = false }) {
        const moved = actorPosition.some((value, axis) => value !== position[axis]);
        for (let axis = 0; axis < 3; axis++) actorPosition[axis] = position[axis];
        knight.root.setPosition(...position);
        knight.root.setRotationFromEuler(0, yaw * degrees, 0);
        const swing = walking ? Math.sin(walkTime * 11) : 0;
        const bob = walking ? Math.abs(swing) * 0.048 : Math.sin(walkTime * 2.8) * 0.012;
        knight.body.setPosition(0, bob, 0);
        knight.arms[0].setRotationFromEuler(swing * 19 - 5, 0, -4);
        knight.arms[1].setRotationFromEuler(-swing * 13 - 6, 0, 7);
        knight.legs[0].setRotationFromEuler(-swing * 31, 0, 0);
        knight.legs[1].setRotationFromEuler(swing * 31, 0, 0);
        if (moved && activeProbes) updateActorIndirect();
    }

    const sampled = [0, 0, 0];
    const bounceColor = [1, 1, 1];
    let activeProbes;
    let multiplier = 0;
    let savedMode;
    function updateEffect({ material, baseColor, scale }) {
        scale.set(
            multiplier * baseColor[0] * bounceColor[0] * Math.max(0, sampled[0]),
            multiplier * baseColor[1] * bounceColor[1] * Math.max(0, sampled[1]),
            multiplier * baseColor[2] * bounceColor[2] * Math.max(0, sampled[2]),
        );
        material.setProperty('emissiveScale', scale);
    }
    function updateActorIndirect() {
        if (activeProbes) {
            interpolate(activeProbes, sampleWeights(actorPosition, floorProbes.length), sampled);
        } else {
            sampled.fill(0);
        }
        for (const effect of knight.effects) updateEffect(effect);
    }

    function setIndirect(probeRGB, { color, intensity, mode = 0 }) {
        if (mode !== savedMode) {
            scene.globals.ambient.skyIllum = indirectOnly(mode) ? 0 : ambientIlluminance;
            savedMode = mode;
        }
        activeProbes = probeRGB;
        multiplier = directOnly(mode) ? 0 : intensity * indirectDisplayGain;
        for (let channel = 0; channel < 3; channel++) bounceColor[channel] = color[channel];
        if (!activeProbes) sampled.fill(0);
        for (const effect of surfaceEffects) {
            if (activeProbes) interpolate(activeProbes, effect.weights, sampled);
            updateEffect(effect);
        }
        updateActorIndirect();
    }

    return {
        scene, camera, cameraNode, actorNode: knight.root, light, lightNode,
        setCamera, setLight, setActor, setIndirect,
    };
}
