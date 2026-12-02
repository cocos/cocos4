import { boot } from './bootstrap.mjs';
import { createGameScene, sceneChoices } from './scene.mjs';

const query = new URLSearchParams(location.search);
const verify = query.has('verify');
const choices = Object.values(sceneChoices);
const sceneKey = choices.find(({ id }) => id === query.get('scene'))?.id ?? 'sponza';
const opened = performance.now();
const get = id => document.getElementById(id);
const value = id => Number(get(id).value);
const time = ms => `${ms.toFixed(1)} ms`;
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const volumeFields = ['volume-x', 'volume-y', 'volume-z', 'probe-count'];
const settingsKey = `cocos-neural-volume:${sceneKey}`;
const phases = {
    capture: '读取场景网格和材质',
    cache: '检查缓存',
    worker: '启动 Worker',
    proxy: '生成几何代理',
    placement: '布置光照探针',
    transport: '计算光照传播',
    samples: '生成训练样本',
    training: '拟合光照模型',
    verify: '校验留出灯位',
    activate: '建立探针并上传权重',
};
const workerPhases = new Set(['worker', 'proxy', 'placement', 'transport', 'samples', 'training', 'verify']);

let cocos;
let world;
let volume;
let firstFrame;
let lastState;
let readyAt;
let readyRow;
let patrolStarted;
let frames = { before: [], worker: [], ready: [] };

function setRange (field, initial, min, max) {
    const input = get(field);
    input.min = min;
    input.max = max;
    input.value = initial;
}

function readVolumeSettings () {
    const { center } = world.controls.probeVolume;
    const c = new cocos.cc.Vec3(...center);
    volume.node.setPosition(c);
    const size = volumeFields.slice(0, 3).map(value);
    if (size.some(x => !Number.isFinite(x) || x <= 0)) throw new Error('探针范围必须为正数。');
    volume.minPosition.set(-size[0] / 2, -size[1] / 2, -size[2] / 2);
    volume.maxPosition.set(size[0] / 2, size[1] / 2, size[2] / 2);
    volume.probeCount = value('probe-count');
    try {
        localStorage.setItem(settingsKey, JSON.stringify(volumeFields.map(value)));
    } catch {
        // The current scene still works when browser storage is disabled.
    }
}

function linearColor (hex) {
    return [1, 3, 5].map(start => {
        const c = parseInt(hex.slice(start, start + 2), 16) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
}

function updateLight () {
    world.setLight({
        position: ['light-x', 'light-y', 'light-z'].map(value),
        color: linearColor(get('light-color').value),
        intensity: value('intensity'),
        mode: value('mode'),
        radius: world.controls.lamp.radius,
    });
}

function updateCamera () {
    const { position } = world.controls.camera;
    world.setCamera({ position: [value('camera-x'), position[1], position[2]], yaw: value('yaw'), pitch: value('pitch') });
}

function updateActor (now) {
    const { position, min, max } = world.controls.actor;
    const walking = get('patrol').checked;
    const t = walking ? (now - patrolStarted) / 1000 : 0;
    const base = value('actor-x');
    const x = walking ? clamp(base + Math.sin(t * 0.8) * (max[0] - min[0]) * 0.14, min[0], max[0]) : base;
    world.setActor({ position: [x, position[1], value('actor-z')], walking, walkTime: t,
        yaw: walking ? Math.sign(Math.cos(t * 0.8)) * Math.PI / 2 : value('actor-yaw') });
}

function setupControls () {
    const { camera, lamp, actor, probeVolume } = world.controls;
    setRange('camera-x', camera.position[0], camera.min[0], camera.max[0]);
    const yaw = camera.yaw ?? 0;
    const pitch = camera.pitch ?? 0;
    setRange('yaw', yaw, yaw - 1.1, yaw + 1.1);
    setRange('pitch', pitch, pitch - 0.62, pitch + 0.62);
    for (const [i, id] of ['light-x', 'light-y', 'light-z'].entries()) setRange(id, lamp.position[i], lamp.min[i], lamp.max[i]);
    setRange('actor-x', actor.position[0], actor.min[0], actor.max[0]);
    setRange('actor-z', actor.position[2], actor.min[2], actor.max[2]);
    volumeFields.slice(0, 3).forEach((id, i) => { get(id).value = probeVolume.size[i]; });
    try {
        const saved = JSON.parse(localStorage.getItem(settingsKey));
        if (Array.isArray(saved) && saved.length === volumeFields.length && saved.every(x => Number.isFinite(x) && x > 0)) {
            volumeFields.forEach((id, i) => { get(id).value = saved[i]; });
        }
    } catch {
        // The default volume is used.
    }

    const listen = (ids, handler) => ids.forEach(id => get(id).addEventListener('input', handler));
    listen(['yaw', 'pitch', 'camera-x'], updateCamera);
    listen(['light-x', 'light-y', 'light-z', 'intensity', 'light-color', 'mode'], updateLight);
    listen(['roughness', 'metallic'], () => world.setSurfaceResponse({ roughness: value('roughness'), metallic: value('metallic') }));
    listen(['actor-x', 'actor-z', 'actor-yaw'], () => { get('patrol').checked = false; updateActor(performance.now()); });
    listen(['patrol'], () => { patrolStarted = performance.now(); updateActor(patrolStarted); });

    const canvas = get('GameCanvas');
    canvas.addEventListener('pointerdown', event => canvas.setPointerCapture(event.pointerId));
    canvas.addEventListener('pointermove', event => {
        if (!canvas.hasPointerCapture(event.pointerId)) return;
        get('yaw').value = clamp(value('yaw') + event.movementX * 0.007, Number(get('yaw').min), Number(get('yaw').max));
        get('pitch').value = clamp(value('pitch') - event.movementY * 0.007, Number(get('pitch').min), Number(get('pitch').max));
        updateCamera();
    });
    canvas.addEventListener('keydown', event => {
        const delta = { ArrowLeft: [0, 0.15], ArrowRight: [0, -0.15], ArrowUp: [-0.15, 0], ArrowDown: [0.15, 0] }[event.key];
        if (!delta) return;
        event.preventDefault();
        get('patrol').checked = false;
        get('actor-x').value = clamp(value('actor-x') + delta[0], actor.min[0], actor.max[0]);
        get('actor-z').value = clamp(value('actor-z') + delta[1], actor.min[2], actor.max[2]);
        get('actor-yaw').value = Math.atan2(delta[0], delta[1]);
        updateActor(performance.now());
    });
    get('retrain').addEventListener('click', () => {
        try {
            readVolumeSettings();
            frames = { before: [], worker: [], ready: [] };
            readyAt = undefined;
            get('status').dataset.ready = 'false';
            for (const row of ['baseline-row', 'training-row', 'complete-row', 'cached-row']) paintFrames(row, []);
            void volume.retrain();
        } catch (error) {
            fail(error);
        }
    });
}

function paintFrames (id, timestamps) {
    const deltas = timestamps.slice(1).map((value, i) => value - timestamps[i]);
    const sorted = [...deltas].sort((a, b) => a - b);
    const fps = deltas.length * 1000 / (timestamps.at(-1) - timestamps[0]);
    const values = deltas.length ? [
        deltas.length, fps.toFixed(1), time(sorted[Math.ceil(sorted.length * .95) - 1]),
        time(sorted.at(-1)), deltas.filter(ms => ms > 1000 / 30).length,
    ] : ['—', '—', '—', '—', '—'];
    get(id).querySelectorAll('td').forEach((td, i) => { td.textContent = values[i]; });
}

function mapProbes (model) {
    const { min, max } = volume.getWorldBounds();
    const canvas = get('probe-map');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const [x, y, z] of model.placement.positions) {
        const u = (x - min.x) / (max.x - min.x);
        const v = (z - min.z) / (max.z - min.z);
        const t = (y - min.y) / (max.y - min.y);
        ctx.fillStyle = `hsl(${30 + 165 * t} 78% 68%)`;
        ctx.beginPath();
        ctx.arc(14 + u * (canvas.width - 28), 14 + v * (canvas.height - 28), 3.2, 0, 2 * Math.PI);
        ctx.fill();
    }
    const { stats, placementMs } = model.placement;
    get('placement-data').textContent = `${stats.candidates} 个候选点，${stats.pilotCount} 个试采灯位，${model.probeCount} 个 Cocos 探针，布点 ${time(placementMs)}。颜色表示高度。`;
}

function showState (state) {
    const status = get('status');
    get('retrain').disabled = state.phase !== 'ready' && state.phase !== 'error';
    get('placement').disabled = get('retrain').disabled;
    get('progress').hidden = !workerPhases.has(state.phase);
    get('progress').value = state.progress;
    if (state.phase === 'error') status.textContent = state.error;
    else if (state.phase !== 'ready') status.textContent = phases[state.phase] ?? '等待第一帧';
    else {
        const { model, verification, inference } = state;
        if (model !== lastState?.model) {
            mapProbes(model);
            const parity = verification ? ` · GPU/CPU ${verification.values} 项，最大误差 ${verification.maxError.toExponential(2)}` : '';
            get('model-data').textContent = `${model.probeCount} 个 Cocos 探针 · ${model.geometry.triangles.toLocaleString()} 个场景三角形 → ${model.geometry.patches} 个传光面片 · ${(model.weights.byteLength / 1024).toFixed(1)} KiB 权重${parity}`;
            get('timings').textContent = `读取场景 ${time(state.captureMs)} · 几何代理 ${time(model.timings.proxyMs)} · 布点 ${time(model.placement.placementMs)} · 传光 ${time(model.timings.transportMs)} · 样本 ${time(model.timings.teacherMs)} · 拟合 ${time(model.timings.fitMs)} · 激活 ${time(state.activationMs)} · 组件总耗时 ${time(state.totalMs)} · 页面到 GI ${time(performance.now() - opened)}`;
            const diagnostics = state.captureDiagnostics;
            get('capture-data').textContent = diagnostics ? JSON.stringify(diagnostics) : '';
        }
        status.textContent = state.cacheHit ? `缓存命中 · 读取 ${time(state.cacheReadMs)} · 本次训练 ${state.trainingRuns} 次`
            : `本次训练 ${state.trainingRuns} 次 · Worker 总耗时 ${time(state.workerMs)}`;
        if (state.cacheNotice) status.textContent += ` · 缓存不可用 ${state.cacheNotice}`;
        if (inference) {
            get('inference-status').textContent = `WebGPU 推理、读回和 SH 写入 ${time(inference.milliseconds)} · 灯位 ${inference.position.map(x => x.toFixed(2)).join(', ')}`;
        }
    }
}

function frame () {
    const now = performance.now();
    const state = volume.runtimeState;
    if (firstFrame === undefined) {
        firstFrame = now;
        get('viewport-status').hidden = true;
        for (const name of ['camera', 'light', 'actor', 'surface']) get(name).disabled = false;
    }
    if (!state) return;
    if (!document.hidden) {
        if (workerPhases.has(state.phase)) frames.worker.push(now);
        else if (state.phase === 'idle' || state.phase === 'capture' || state.phase === 'cache') frames.before.push(now);
    }
    if (state !== lastState) {
        showState(state);
        lastState = state;
    }
    if (state.phase !== 'ready') return;
    if (verify) get('verify-state').textContent = JSON.stringify(world.getActorProbeState());
    if (readyAt === undefined) {
        readyAt = now;
        readyRow = state.cacheHit ? 'cached-row' : 'complete-row';
        paintFrames('baseline-row', frames.before);
        paintFrames('training-row', frames.worker);
        get('timings').dataset.firstFrameMs = (firstFrame - opened).toFixed(1);
    }
    if (now - readyAt < 2000) {
        if (!document.hidden) frames.ready.push(now);
    } else if (get('status').dataset.ready !== 'true') {
        paintFrames(readyRow, frames.ready);
        get('status').dataset.ready = 'true';
    }
}

function fail (error) {
    const message = error instanceof Error ? error.message : String(error);
    get('status').textContent = message;
    if (!get('viewport-status').hidden) get('viewport-status').textContent = message;
    console.error(error);
}

async function start () {
    const select = get('scene-select');
    for (const { id, name } of choices) select.add(new Option(name, id));
    select.value = sceneKey;
    select.addEventListener('change', () => {
        query.set('scene', select.value);
        location.search = query.toString();
    });
    const descriptor = choices.find(choice => choice.id === sceneKey);
    get('scene-title').textContent = `${descriptor?.name ?? 'Sponza'} 神经光照`;
    get('scene-source').textContent = descriptor?.source ?? '';
    cocos = await boot(get('GameCanvas'));
    world = await createGameScene(cocos.cc, sceneKey);
    const { cc, game } = cocos;
    const volumeNode = new cc.Node('Neural Probe Volume');
    world.scene.addChild(volumeNode);
    volume = volumeNode.addComponent(cc.NeuralProbeVolume);
    volume.light = world.light ?? world.lightNode.getComponent(cc.SphereLight);
    const { lamp, probeVolume } = world.controls;
    volume.useProbeBoundsForLight = false;
    volume.minLightPosition.set(...lamp.min.map((x, i) => x - probeVolume.center[i]));
    volume.maxLightPosition.set(...lamp.max.map((x, i) => x - probeVolume.center[i]));
    volume.indirectIntensity = lamp.indirectGain ?? 1;
    volume.verifyInference = verify;
    setupControls();
    readVolumeSettings();
    patrolStarted = performance.now();
    updateLight();
    updateCamera();
    updateActor(patrolStarted);
    cc.director.on(cc.Director.EVENT_AFTER_DRAW, frame);
    cc.director.on(cc.Director.EVENT_BEFORE_UPDATE, () => {
        if (get('patrol').checked) updateActor(performance.now());
    });
    cc.director.runSceneImmediate(world.scene);
    game.run();
}

start().catch(fail);
