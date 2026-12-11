export const sceneChoices = {
    sponza: {
        id: 'sponza',
        name: 'Sponza',
        source: 'cocos-test-projects/assets/cases/light-probe/sponza.scene',
        attribution: 'Sponza Scene by kevin.kayu · CC BY 4.0',
    },
    corridor: {
        id: 'corridor',
        name: 'Corridor',
        source: 'cocos-test-projects/assets/cases/reflection-probe/reflection-probe2.scene',
        attribution: 'Cocos Creator reflection-probe2 · Corridor_FOR_Sf.fbx',
    },
};

// Demo interaction defaults. The runtime captures transport geometry and
// chooses probe positions from the actual scene objects.
const presets = {
    sponza: {
        camera: { position: [7.25, 2.10, 0.46], min: [-6, 2.10, 0.46], max: [8.35, 2.10, 0.46], far: 80 },
        lamp: { position: [1, 2.65, -0.05], min: [-6.65, 1.18, -1.15], max: [6, 3.65, 1], radius: 0.19, flux: 9000, range: 27, indirectGain: 5 },
        actor: { position: [2.3, 0, 0.38], min: [-6, 0, -0.65], max: [5.75, 0, 0.65], scale: 1 },
        probeVolume: { center: [0, 2.95, 0], size: [17, 5.78, 5.8] },
        samples: { x: 3.47, y: 0, z: [-0.88, 0.65], scale: 1 },
        ambient: { color: [0.59, 0.52, 0.48], illuminance: 4700 },
    },
    corridor: {
        camera: { min: [2.5, 9, 0], max: [72, 9, 0], far: 140, demoTilt: -0.10 },
        lamp: { position: [29, 8, 0.35], min: [-4, 3, -3.4], max: [76, 14, 3.4], radius: 0.75, flux: 128000, range: 100, indirectGain: 8 },
        actor: { position: [33, 0.32, 0.4], min: [1, 0.32, -2.2], max: [68, 0.32, 2.2], scale: 3 },
        samples: { x: 24.7, y: 0.32, z: [2.64, -2.15], scale: 3 },
        ambient: { color: [0.55, 0.60, 0.65], illuminance: 7200 },
    },
};

const generated = new URL('./assets/generated/', import.meta.url);
const directOnly = (mode) => mode === 1 || mode === 'direct';
const indirectOnly = (mode) => mode === 2 || mode === 3 || mode === 4 || mode === 'indirect';
const linearToSrgb = (value) => value <= 0.0031308
    ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
const degrees = 180 / Math.PI;

function defaultProbeVolume(parts) {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const { center } of parts) {
        for (let axis = 0; axis < 3; axis++) {
            min[axis] = Math.min(min[axis], center[axis]);
            max[axis] = Math.max(max[axis], center[axis]);
        }
    }
    // Cocos samples the field at the receiver's world-space model center.
    // Pad the authored centers so floor, roof and side walls can all receive it.
    return {
        center: min.map((v, axis) => (v + max[axis]) * 0.5),
        size: min.map((v, axis) => Math.ceil(max[axis] - v + 1)),
    };
}

async function fetchScene(key, name) {
    const directory = key === 'sponza' ? generated : new URL(`${key}/`, generated);
    const [manifest, geometry] = await Promise.all([
        fetch(new URL('scene.json', directory)), fetch(new URL('geometry.bin', directory)),
    ]);
    if (!manifest.ok || !geometry.ok) {
        throw new Error(`找不到 ${name} 场景产物。请先运行 python3 demos/neural-light/game/assets/pack-${key}.py。`);
    }
    const info = await manifest.json();
    if (info.version !== 1) throw new Error(`${name} geometry manifest version does not match.`);
    return { info, buffer: await geometry.arrayBuffer(), directory };
}

async function loadTexture(cc, asset, directory) {
    const image = new Image();
    image.src = new URL(asset, directory).href;
    await image.decode();
    const texture = new cc.Texture2D();
    texture.image = new cc.ImageAsset(image);
    const repeat = cc.Texture2D.WrapMode.REPEAT;
    texture.setWrapMode(repeat, repeat);
    return texture;
}

function makeMaterial(cc, config, textures = {}) {
    const material = new cc.Material();
    const states = config.doubleSided ? { rasterizerState: { cullMode: cc.gfx.CullMode.NONE } } : undefined;
    material.initialize({
        effectName: 'builtin-standard',
        defines: {
            USE_ALBEDO_MAP: !!textures.mainTexture,
            USE_NORMAL_MAP: !!textures.normalMap,
            USE_METALLIC_ROUGHNESS_MAP: !!textures.metallicRoughnessMap,
            USE_EMISSIVE_MAP: !!textures.emissiveMap,
            USE_ALPHA_TEST: config.masked || false,
            ALPHA_TEST_CHANNEL: 'a',
        },
        states,
    });
    const srgb = config.srgbColor ?? config.baseColor.map((v, i) => i === 3 ? v : linearToSrgb(v));
    const [r, g, b, alpha = 1] = srgb;
    material.setProperty('mainColor', new cc.Vec4(r, g, b, alpha));
    material.setProperty('roughness', config.roughness ?? 0.86);
    material.setProperty('metallic', config.metallic ?? 0);
    material.setProperty('specularIntensity', config.specular ?? 0.28);
    for (const [name, texture] of Object.entries(textures)) material.setProperty(name, texture);
    if (config.emissiveScale) material.setProperty('emissiveScale', new cc.Vec3(...config.emissiveScale));
    if (config.masked) material.setProperty('alphaThreshold', config.cutoff);
    return material;
}

function nodeAt(cc, parent, name, position = [0, 0, 0]) {
    const node = new cc.Node(name);
    node.setPosition(...position);
    parent.addChild(node);
    return node;
}

function renderMesh(cc, node, mesh, material, staticGeometry = false) {
    node.mobility = staticGeometry ? cc.MobilityMode.Static : cc.MobilityMode.Movable;
    const renderer = node.addComponent(cc.MeshRenderer);
    renderer.bakeSettings.bakeToLightProbe = staticGeometry;
    renderer.bakeSettings.useLightProbe = true;
    renderer.mesh = mesh;
    renderer.setMaterial(material, 0);
    return renderer;
}

function buildKnight(cc, scene, box, ball, { position, scale }) {
    const root = nodeAt(cc, scene, 'Walkable knight', position);
    root.setScale(scale, scale, scale);
    const body = nodeAt(cc, root, 'Knight rig');
    const materials = [];
    function palette(baseColor, metallic = 0, roughness = 0.66) {
        const material = makeMaterial(cc, { baseColor, metallic, roughness, specular: metallic ? 0.66 : 0.3 });
        materials.push(material);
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
    const torso = part(body, 'Armor core', [0, 0.91, 0], [0.50, 0.52, 0.31], plate, ball).getComponent(cc.MeshRenderer);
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
    return { root, body, torso, materials, arms, legs };
}

function buildMaterialSamples(cc, scene, box, ball, { x, y, z, scale }) {
    const polished = makeMaterial(cc, { baseColor: [0.84, 0.86, 0.92], metallic: 1, roughness: 0.22 });
    const rough = makeMaterial(cc, { baseColor: [0.84, 0.86, 0.92], metallic: 1, roughness: 0.72 });
    const stoneBase = makeMaterial(cc, { baseColor: [0.27, 0.23, 0.17], roughness: 0.7 });
    for (const [material, label, depth] of [[polished, 'Adjustable polished steel', z[0]], [rough, 'Rough steel comparison', z[1]]]) {
        const pedestal = nodeAt(cc, scene, `${label} pedestal`, [x, y + 0.18 * scale, depth]);
        pedestal.setScale(0.74 * scale, 0.36 * scale, 0.74 * scale);
        renderMesh(cc, pedestal, box, stoneBase);
        const sphere = nodeAt(cc, scene, label, [x, y + 0.77 * scale, depth]);
        sphere.setScale(0.82 * scale, 0.82 * scale, 0.82 * scale);
        renderMesh(cc, sphere, ball, material);
    }
    return { materials: [polished, rough, stoneBase], polished };
}

/** Render the selected test-project environment using public Cocos scene APIs. */
export async function createGameScene(cc, sceneKey = 'sponza') {
    const source = sceneChoices[sceneKey];
    if (!source) throw new Error(`Unknown neural-light scene: ${sceneKey}`);
    const { info, buffer, directory } = await fetchScene(sceneKey, source.name);
    const preset = presets[sceneKey];
    const { camera: cameraPreset, ambient, samples: samplePreset, ...controls } = preset;
    controls.probeVolume ??= defaultProbeVolume(info.primitives);
    const sourceDirection = info.camera?.direction ?? [-1, 0, 0];
    controls.camera = {
        ...cameraPreset,
        position: info.camera?.position ?? cameraPreset.position,
        pitch: Math.asin(sourceDirection[1]) + (cameraPreset.demoTilt ?? 0),
        yaw: Math.atan2(sourceDirection[2], -sourceDirection[0]),
    };
    const scene = new cc.Scene(`Neural Light — ${source.name}`);
    scene.globals.ambient.skyLightingColor = new cc.Color(...ambient.color.map(value => Math.round(value * 255)), 255);
    scene.globals.ambient.skyIllum = ambient.illuminance;
    const environment = nodeAt(cc, scene, source.name);
    const createMesh = cc.utils.MeshUtils.createMesh;
    const emissiveMaterials = [];
    const materials = await Promise.all(info.materials.map(async config => {
        const maps = {};
        await Promise.all(Object.entries({
            mainTexture: config.mainTexture ?? config.texture,
            normalMap: config.normalMap,
            metallicRoughnessMap: config.metallicRoughnessMap,
            emissiveMap: config.emissiveMap,
        }).map(async ([name, asset]) => {
            if (asset) maps[name] = await loadTexture(cc, asset, directory);
        }));
        const material = makeMaterial(cc, config, maps);
        if (config.emissiveScale) emissiveMaterials.push([material, new cc.Vec3(...config.emissiveScale)]);
        return material;
    }));
    const floats = ([byteOffset, length]) => new Float32Array(buffer, byteOffset, length);
    for (const part of info.primitives) {
        const mesh = createMesh({
            positions: floats(part.positions),
            normals: floats(part.normals),
            uvs: floats(part.uvs),
            tangents: part.tangents && floats(part.tangents),
            indices: new Uint32Array(buffer, ...part.indices),
        }, undefined, { calculateBounds: true });
        renderMesh(cc, nodeAt(cc, environment, part.name), mesh, materials[part.material], true);
    }
    const box = createMesh(cc.primitives.box());
    const ball = createMesh(cc.primitives.sphere(0.5, { segments: 16 }));
    const knight = buildKnight(cc, scene, box, ball, controls.actor);
    const sampleBall = createMesh(cc.primitives.sphere(0.5, { segments: 32 }));
    const samples = buildMaterialSamples(cc, scene, box, sampleBall, samplePreset);
    const responders = [...materials, ...knight.materials, ...samples.materials];

    const cameraNode = nodeAt(cc, scene, 'Demo camera');
    const camera = cameraNode.addComponent(cc.Camera);
    camera.clearColor = new cc.Color(23, 28, 39, 255);
    camera.fov = 52;
    camera.near = 0.08;
    camera.far = cameraPreset.far;
    const look = new cc.Vec3();
    function setCamera({ yaw = controls.camera.yaw, pitch = controls.camera.pitch, distance = 0, position = controls.camera.position } = {}) {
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
    light.range = controls.lamp.range;
    const initialVisibility = light.visibility;
    const lamp = nodeAt(cc, lightNode, 'Visible lantern');
    const lampMaterial = new cc.Material();
    lampMaterial.initialize({ effectName: 'builtin-unlit' });
    const lampRenderer = lamp.addComponent(cc.MeshRenderer);
    lampRenderer.bakeSettings.bakeToLightProbe = false;
    lampRenderer.mesh = ball;
    lampRenderer.setMaterial(lampMaterial, 0);
    const lampColor = new cc.Color();
    function setLight({ position, color, intensity, radius = controls.lamp.radius, mode = 0 }) {
        lightNode.setPosition(...position);
        light.size = radius;

        const rgb = color.map((channel) => Math.round(255 * linearToSrgb(Math.min(1, Math.max(0, channel)))));
        lampColor.set(rgb[0], rgb[1], rgb[2], 255);
        light.color = lampColor;
        light.luminousFlux = controls.lamp.flux * intensity;
        lampMaterial.setProperty('mainColor', lampColor);
        lamp.setScale(radius * 2, radius * 2, radius * 2);
        setDisplayMode(mode);
    }

    function setActor({ position, yaw = 0, walkTime = 0, walking = false }) {
        knight.root.setPosition(...position);
        knight.root.setRotationFromEuler(0, yaw * degrees, 0);
        const swing = walking ? Math.sin(walkTime * 11) : 0;
        const bob = walking ? Math.abs(swing) * 0.048 : 0;
        knight.body.setPosition(0, bob, 0);
        knight.arms[0].setRotationFromEuler(swing * 19 - 5, 0, -4);
        knight.arms[1].setRotationFromEuler(-swing * 13 - 6, 0, 7);
        knight.legs[0].setRotationFromEuler(-swing * 31, 0, 0);
        knight.legs[1].setRotationFromEuler(swing * 31, 0, 0);
    }

    const probeInfo = scene.globals.lightProbeInfo;
    const noEmission = new cc.Vec3();
    let savedMode;
    function setDisplayMode(mode) {
        if (mode === savedMode) return;
        const hideDirect = indirectOnly(mode);
        // Keep the SphereLight active for NeuralProbeVolume to read its flux,
        // color and transform. Restrict its forward-pass visibility instead.
        light.visibility = hideDirect ? 0 : initialVisibility;
        lamp.active = !hideDirect;
        scene.globals.ambient.skyIllum = hideDirect ? 0 : ambient.illuminance;
        const response = new cc.Vec4(
            !directOnly(mode) && mode !== 3 ? 1 : 0,
            !directOnly(mode) && mode !== 4 ? 1 : 0,
            0, 0,
        );
        for (const material of responders) material.setProperty('neuralRelightControl', response);
        for (const [material, strength] of emissiveMaterials) material.setProperty('emissiveScale', hideDirect ? noEmission : strength);
        savedMode = mode;
    }

    function setSurfaceResponse({ roughness, metallic }) {
        if (Number.isFinite(roughness)) samples.polished.setProperty('roughness', Math.max(0.04, Math.min(1, roughness)));
        if (Number.isFinite(metallic)) samples.polished.setProperty('metallic', Math.max(0, Math.min(1, metallic)));
    }

    function getActorProbeState() {
        const renderedModel = knight.torso?.model;
        const center = renderedModel?.worldBounds?.center;
        const topology = center ? probeInfo.findNeuralProbeField(center)?.data : null;
        const position = center ? [center.x, center.y, center.z] : null;
        const renderSH = Array.from(renderedModel?._localSHData ?? []);
        const state = {
            position, renderSH, probeCount: topology?.probes.length ?? 0, dataRevision: topology?.revision ?? 0,
            valid: false, tetrahedron: -1, weights: [], coefficients: [],
        };
        if (!center || !topology) return state;
        const weights = new cc.Vec4();
        const tetrahedron = topology.getInterpolationWeights(center, -1, weights);
        if (tetrahedron < 0 || tetrahedron >= topology.tetrahedrons.length) return state;
        const values = [];
        state.valid = topology.getInterpolationSHCoefficients(tetrahedron, weights, values);
        state.tetrahedron = tetrahedron;
        state.weights = [weights.x, weights.y, weights.z, weights.w];
        state.coefficients = values.flatMap(({ x, y, z }) => [x, y, z]);
        return state;
    }

    return {
        scene, camera, cameraNode, actorNode: knight.root, light, lightNode, controls,
        setCamera, setLight, setActor, setDisplayMode, setSurfaceResponse, getActorProbeState,
    };
}
