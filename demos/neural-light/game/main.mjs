import { boot } from './bootstrap.mjs';
import { sceneModelKey, openModelCache } from './cache.mjs';
import { createProbeInference } from './inference.mjs';
import { createGameScene, gameGeometry } from './scene.mjs';

const query = new URLSearchParams(location.search);
const trainingOptions = { trainingCount: 320, heldoutCount: 24, epochs: 320, seed: 4211 };
const phaseLabels = { transport: '计算漫反射传播', samples: '生成灯位训练样本', training: '拟合光照模型', verify: '检查留出的灯位' };
const phaseOrder = Object.keys(phaseLabels);
const sampleMs = 2000;
const get = id => document.getElementById(id);
const value = id => Number(get(id).value);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const formatMs = ms => `${ms.toFixed(1)} ms`;
const clamp = (x, low, high) => Math.min(high, Math.max(low, x));

const canvas = get('GameCanvas');
const notice = get('viewport-status');
const status = get('status');
const progress = get('progress');
const modelData = get('model-data');
const inferenceStatus = get('inference-status');
const retrain = get('retrain');

let world, cocos, cache, cacheKey, probeInference;
let probeRGB = null;
let lightRevision = 0;
let desiredPosition;
let calculating = null;
let measuring = null;
let cacheNote = '';
let completedRuns = 0;
let viewChanged = false;
let patrolStarted;
let lastPatrolPosition = [value('actor-x'), 0, value('actor-z')];

function markInteraction() {
    viewChanged = true;
    if (measuring) measuring.changed = true;
}

function linearColor(hex) {
    return [1, 3, 5].map(start => {
        const channel = parseInt(hex.slice(start, start + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
}

function lightState() {
    const hex = get('light-color').value;
    return {
        position: [value('light-x'), value('light-y'), value('light-z')],
        color: linearColor(hex),
        intensity: value('intensity'),
        mode: value('mode'),
    };
}

function moveCamera() {
    world.setCamera({ position: [value('camera-x'), 2.1, 0.46], yaw: value('yaw'), pitch: value('pitch') });
}

function moveActor(now) {
    const time = (now - patrolStarted) / 1000;
    const position = [value('actor-x'), 0, value('actor-z')];
    const patrol = get('patrol').checked;
    let yaw = value('actor-yaw');
    if (patrol) {
        position[0] += Math.sin(time * 1.05) * 1.12;
        position[2] += Math.sin(time * 0.69) * 0.21;
        const dx = position[0] - lastPatrolPosition[0];
        const dz = position[2] - lastPatrolPosition[2];
        if (dx || dz) yaw = Math.atan2(dx, dz);
        lastPatrolPosition = position;
    }
    world.setActor({ position, yaw, walkTime: time, walking: patrol });
}

function onDraw() {
    if (!measuring) return;
    if (document.hidden) measuring.hidden = true;
    measuring.frames.push(performance.now());
}

function startMeasure() {
    if (measuring) throw new Error('帧率采样仍在进行。');
    measuring = { frames: [], hidden: document.hidden, changed: viewChanged };
    patrolStarted = performance.now();
}

function finishMeasure(rowId) {
    const { frames, hidden, changed } = measuring;
    measuring = null;
    const intervals = frames.slice(1).map((time, index) => time - frames[index]);
    const sorted = [...intervals].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
    const fps = intervals.length * 1000 / (frames.at(-1) - frames[0]);
    const cells = [
        intervals.length,
        intervals.length ? fps.toFixed(1) : '—',
        intervals.length ? formatMs(p95) : '—',
        intervals.length ? formatMs(sorted.at(-1)) : '—',
        intervals.filter(frame => frame > 1000 / 30).length,
    ];
    const row = get(rowId);
    const invalid = hidden || changed;
    row.dataset.valid = String(!invalid);
    row.title = hidden ? '测量时页面不可见' : changed ? '测量时操作过场景' : '';
    row.querySelectorAll('td').forEach((cell, index) => {
        cell.textContent = index === 0 && invalid ? `${cells[0]}（有干扰）` : cells[index];
    });
}

async function sample(rowId) {
    startMeasure();
    await sleep(sampleMs);
    finishMeasure(rowId);
}

function showIndirect() {
    world.setIndirect(probeRGB, lightState());
}

async function updateProbes() {
    if (!probeInference || calculating || !desiredPosition) return;
    calculating = (async () => {
        while (desiredPosition) {
            const revision = lightRevision;
            const position = desiredPosition;
            desiredPosition = null;
            const start = performance.now();
            const rgb = await probeInference.run(position);
            if (revision === lightRevision) {
                probeRGB = rgb;
                showIndirect();
                inferenceStatus.textContent = `WebGPU 推理至探针读回 ${formatMs(performance.now() - start)} · 灯位 ${position.map(x => x.toFixed(2)).join(', ')}`;
            }
        }
    })();
    try {
        await calculating;
    } finally {
        calculating = null;
    }
}

function updateLight(positionChanged) {
    const light = lightState();
    world.setLight(light);
    showIndirect();
    if (positionChanged) {
        ++lightRevision;
        desiredPosition = light.position;
        return updateProbes();
    }
}

function showError(error) {
    const message = error instanceof Error ? error.message : String(error);
    status.textContent = message;
    console.error(error);
}

function setupControls() {
    document.addEventListener('visibilitychange', () => {
        if (measuring && document.hidden) measuring.hidden = true;
    });
    for (const [axis, id] of ['light-x', 'light-y', 'light-z'].entries()) {
        get(id).min = gameGeometry.lightDomain.min[axis];
        get(id).max = gameGeometry.lightDomain.max[axis];
    }
    for (const id of ['camera', 'light', 'actor']) get(id).disabled = false;
    const onInput = (ids, update) => {
        for (const id of ids) get(id).addEventListener('input', () => {
            markInteraction();
            Promise.resolve(update()).catch(showError);
        });
    };
    onInput(['yaw', 'pitch', 'camera-x'], moveCamera);
    onInput(['light-x', 'light-y', 'light-z'], () => updateLight(true));
    onInput(['intensity', 'light-color', 'mode'], () => updateLight(false));
    onInput(['actor-x', 'actor-z', 'actor-yaw'], () => {
        get('patrol').checked = false;
        moveActor(performance.now());
    });
    onInput(['patrol'], () => {
        patrolStarted = performance.now();
        moveActor(patrolStarted);
    });

    canvas.addEventListener('pointerdown', event => canvas.setPointerCapture(event.pointerId));
    canvas.addEventListener('pointermove', event => {
        if (!canvas.hasPointerCapture(event.pointerId)) return;
        markInteraction();
        get('yaw').value = clamp(value('yaw') + event.movementX * 0.007, -1.1, 1.1);
        get('pitch').value = clamp(value('pitch') - event.movementY * 0.007, -.62, .62);
        moveCamera();
    });
    canvas.addEventListener('keydown', event => {
        const offset = { ArrowUp: [0.15, 0], ArrowDown: [-0.15, 0], ArrowLeft: [0, 0.1], ArrowRight: [0, -0.1] }[event.key];
        if (!offset) return;
        event.preventDefault();
        markInteraction();
        get('patrol').checked = false;
        get('actor-x').value = value('actor-x') + offset[0];
        get('actor-z').value = value('actor-z') + offset[1];
        get('actor-yaw').value = Math.atan2(...offset);
        moveActor(performance.now());
    });
    retrain.addEventListener('click', () => {
        viewChanged = false;
        runExperiment(null).catch(showError);
    });
}

async function train() {
    const start = performance.now();
    const worker = new Worker(new URL('./train.worker.mjs', import.meta.url), { type: 'module' });
    const requestId = ++completedRuns;
    progress.hidden = false;
    progress.value = 0;
    startMeasure();
    try {
        const artifact = await new Promise((resolve, reject) => {
            worker.onmessage = ({ data }) => {
                if (data.requestId !== requestId) return;
                if (data.type === 'progress') {
                    const phase = phaseOrder.indexOf(data.phase);
                    progress.value = (phase + data.fraction) / phaseOrder.length;
                    status.textContent = `后台训练 · ${phaseLabels[data.phase]} ${Math.round(data.fraction * 100)}%`;
                } else if (data.type === 'result') {
                    resolve(data.artifact);
                } else {
                    reject(new Error(data.message));
                }
            };
            worker.onerror = event => reject(new Error(event.message || '训练 Worker 无法启动。'));
            worker.postMessage({ type: 'train', requestId, scene: gameGeometry, options: trainingOptions });
        });
        const wall = performance.now() - start;
        return { artifact, wall };
    } finally {
        finishMeasure('training-row');
        worker.terminate();
        progress.hidden = true;
    }
}

async function verify(inference, artifact) {
    let maxAbsError = 0;
    let values = 0;
    for (const { position, expected } of artifact.validation) {
        const result = await inference.run(position);
        for (let index = 0; index < result.length; ++index) {
            const error = Math.abs(result[index] - expected[index]);
            if (!Number.isFinite(error)) throw new Error('WebGPU 输出了非有限光照。');
            maxAbsError = Math.max(maxAbsError, error);
            ++values;
        }
    }
    if (!values || maxAbsError > 1e-4) throw new Error(`WebGPU 推理一致性验证失败 ${maxAbsError}`);
    return ` · GPU/CPU 对比 ${values} 项，最大误差 ${maxAbsError.toExponential(2)}`;
}

async function runExperiment(cached) {
    retrain.disabled = true;
    status.dataset.ready = 'false';
    try {
        if (calculating) await calculating;
        probeInference?.destroy();
        probeInference = null;
        probeRGB = null;
        showIndirect();
        let artifact, prefix;
        if (cached) {
            artifact = cached.artifact;
            prefix = `缓存命中，读取 ${formatMs(cached.readMs)} · 本次训练 0 次`;
            status.textContent = prefix;
        } else {
            for (const rowId of ['baseline-row', 'training-row', 'complete-row', 'cached-row']) {
                get(rowId).querySelectorAll('td').forEach(cell => { cell.textContent = '—'; });
            }
            inferenceStatus.textContent = '';
            modelData.textContent = '';
            status.textContent = '测量训练前的帧率…';
            await sample('baseline-row');
            const trained = await train();
            artifact = trained.artifact;
            prefix = `本次训练 ${completedRuns} 次 · Worker 往返 ${formatMs(trained.wall)}`;
            if (cache) {
                try {
                    const start = performance.now();
                    await cache.save(cacheKey, artifact, gameGeometry.probes.length);
                    cacheNote = ` · 权重已缓存，写入 ${formatMs(performance.now() - start)}`;
                } catch (error) {
                    cacheNote = ` · 缓存写入失败 ${error.message}`;
                }
            }
            status.textContent = prefix + cacheNote;
        }
        const { timings, metrics } = artifact;
        const detail = [
            `${artifact.probeCount} 个探针`,
            `${artifact.training.samples} 个训练灯位，${artifact.training.heldout} 个留出灯位`,
            `${artifact.training.epochs} 轮`,
            `${(artifact.weights.byteLength / 1024).toFixed(1)} KiB 权重`,
            `相对 L2 ${(metrics.heldoutRelativeL2 * 100).toFixed(2)}%`,
        ].join(' · ');
        const activationStart = performance.now();
        const inference = createProbeInference(cocos, artifact);
        let parity = '';
        try {
            if (query.has('verify')) parity = await verify(inference, artifact);
        } catch (error) {
            inference.destroy();
            throw error;
        }
        probeInference = inference;
        await updateLight(true);
        const activation = query.has('verify') ? '' : ` · 模型启用 ${formatMs(performance.now() - activationStart)}`;
        modelData.textContent = `${detail} · 传播 ${formatMs(timings.transportMs)} · 样本 ${formatMs(timings.teacherMs)} · 拟合 ${formatMs(timings.fitMs)}${activation}${parity}`;
        await sleep(200);
        await sample(cached ? 'cached-row' : 'complete-row');
        status.dataset.ready = 'true';
    } finally {
        retrain.disabled = false;
    }
}

async function start() {
    cocos = await boot(canvas);
    world = await createGameScene(cocos.cc);
    patrolStarted = performance.now();
    moveCamera();
    moveActor(patrolStarted);
    updateLight(true);
    const { cc, game } = cocos;
    const firstFrame = new Promise(resolve => cc.director.once(cc.Director.EVENT_AFTER_DRAW, resolve));
    cc.director.on(cc.Director.EVENT_AFTER_DRAW, onDraw);
    cc.director.on(cc.Director.EVENT_BEFORE_UPDATE, () => moveActor(performance.now()));
    cc.director.runSceneImmediate(world.scene);
    game.run();
    await firstFrame;
    notice.hidden = true;
    setupControls();

    let cached = null;
    try {
        cacheKey = await sceneModelKey(gameGeometry, trainingOptions);
        cache = await openModelCache();
        const start = performance.now();
        const artifact = await cache.load(cacheKey, gameGeometry.probes.length);
        if (artifact) cached = { artifact, readMs: performance.now() - start };
    } catch (error) {
        cacheNote = ` · 缓存不可用 ${error.message}`;
    }
    await sleep(600);
    await runExperiment(cached);
}

start().catch(error => {
    if (!notice.hidden) notice.textContent = error.message;
    showError(error);
});
