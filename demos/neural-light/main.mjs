import { createRelightRenderer, loadTrainedModel } from './relight.mjs';

const canvas = document.querySelector('#GameCanvas');
const startup = document.querySelector('#startup');
const backend = document.querySelector('#backend');
const controls = document.querySelector('#controls');
const handle = document.querySelector('#light-handle');
const modelLabel = document.querySelector('#model-label');
const dispatchLabel = document.querySelector('#dispatch-count');
const verification = document.querySelector('#verification');
const depth = document.querySelector('#depth');
const radius = document.querySelector('#radius');
const intensity = document.querySelector('#intensity');
const color = document.querySelector('#light-color');
const modes = [...document.querySelectorAll('[data-mode]')];

const presets = {
    left: [-0.72, 1.37, -0.29],
    center: [0, 1.56, 0.24],
    right: [0.69, 1.50, -0.14],
};
const cameraZ = 3.6;
const cameraY = 1;
const cameraTanHalfFov = 1 / 2.8;
const maxRenderSide = 920;
const boxes = [
    { min: [-0.68, 0, -0.53], max: [-0.14, 0.82, 0.07] },
    { min: [0.12, 0, -0.05], max: [0.67, 0.43, 0.52] },
];

function colorToLinear(hex) {
    return [1, 3, 5].map((index) => {
        const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
}

function resetState() {
    return {
        position: [...presets.center],
        radius: 0.09,
        intensity: 2.85,
        color: colorToLinear('#fff8ef'),
        hexColor: '#fff8ef',
        mode: 0,
    };
}

let state = resetState();
let failed = false;

function reportFailure(error) {
    if (failed) return;
    failed = true;
    controls.disabled = true;
    handle.hidden = true;
    backend.dataset.state = 'error';
    backend.textContent = '初始化或渲染失败';
    startup.hidden = false;
    startup.textContent = error instanceof Error ? error.message : String(error);
    console.error(error);
}

function updateControls() {
    const [x, y, z] = state.position;
    const boxDistances = boxes.map(({ min, max }) => Math.hypot(
        ...state.position.map((value, axis) => Math.max(min[axis] - value, value - max[axis], 0)),
    ));
    const clearance = Math.min(1 - Math.abs(x), y, 2 - y, 1 - Math.abs(z), ...boxDistances) - 0.002;
    const radiusStep = Number(radius.step);
    const minRadius = Number(radius.min);
    const maxRadius = Math.min(0.24, minRadius + Math.floor((clearance - minRadius) / radiusStep) * radiusStep);
    radius.max = maxRadius.toFixed(3);
    state.radius = Math.min(state.radius, maxRadius);
    depth.value = state.position[2];
    radius.value = state.radius;
    intensity.value = state.intensity;
    color.value = state.hexColor;
    document.querySelector('#depth-value').value = state.position[2].toFixed(2);
    document.querySelector('#radius-value').value = state.radius.toFixed(2);
    document.querySelector('#intensity-value').value = state.intensity.toFixed(2);
    for (const button of modes) {
        button.setAttribute('aria-pressed', String(Number(button.dataset.mode) === state.mode));
    }
}

function positionHandle() {
    const { width, height } = canvas.getBoundingClientRect();
    const [x, y, z] = state.position;
    const halfImage = Math.min(width, height) * 0.5;
    const toScreen = halfImage / (cameraTanHalfFov * (cameraZ - z));
    handle.style.left = `${width * 0.5 + x * toScreen}px`;
    handle.style.top = `${height * 0.5 - (y - cameraY) * toScreen}px`;
}

function renderSize() {
    const { width, height } = canvas.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio || 1, maxRenderSide / Math.max(width, height, 1));
    return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

async function start() {
    const startTime = performance.now();
    const model = await loadTrainedModel();
    [canvas.width, canvas.height] = renderSize();
    const renderer = await createRelightRenderer(canvas, model, reportFailure);
    const parameters = new URLSearchParams(location.search);
    await renderer.drawOnceAndCheck(state);
    const startupMs = performance.now() - startTime;
    const diagnostics = [];
    if (parameters.has('verify')) {
        verification.hidden = false;
        verification.textContent = '正在比较 GPU 推理与 CPU 参考值…';
        const { valuesCompared, maxAbsoluteError } = await renderer.verifyModel();
        diagnostics.push(`PASS · ${valuesCompared} 个模型输出值 · 最大绝对误差 ${maxAbsoluteError.toExponential(3)}`);
        verification.textContent = diagnostics.join('\n');
    }
    if (parameters.has('benchmark')) {
        verification.hidden = false;
        verification.textContent = [...diagnostics, '正在测量 WebGPU 提交到完成的延迟…'].join('\n');
        const { sampleCount, inference, display, frame } = await renderer.benchmark(state);
        const format = ({ p50, p95 }) => `${p50.toFixed(2)} / ${p95.toFixed(2)} ms`;
        diagnostics.push(
            `加载到首帧 ${startupMs.toFixed(0)} ms · ${canvas.width}×${canvas.height} · ${sampleCount} 轮`,
            '提交到完成 P50 / P95',
            `推理 ${format(inference)} · 显示 ${format(display)} · 整帧 ${format(frame)}`,
        );
        verification.textContent = diagnostics.join('\n');
    }
    if (failed) return;

    modelLabel.textContent = `3 → 32 → 32 → ${model.info.layers[3]}`;
    backend.dataset.state = 'ready';
    backend.textContent = 'WebGPU 推理已就绪';
    startup.hidden = true;
    controls.disabled = false;
    handle.hidden = false;

    let scheduledFrame = 0;
    function invalidate() {
        positionHandle();
        if (scheduledFrame || failed) return;
        scheduledFrame = requestAnimationFrame(() => {
            scheduledFrame = 0;
            try {
                const [width, height] = renderSize();
                if (width !== canvas.width || height !== canvas.height) renderer.resize(width, height);
                dispatchLabel.textContent = String(renderer.draw(state));
            } catch (error) {
                reportFailure(error);
            }
        });
    }

    function setLight(position) {
        const { min, max } = model.info.lightDomain;
        state.position = position.map((value, i) => Math.max(min[i], Math.min(value, max[i])));
        updateControls();
        invalidate();
    }

    for (const button of document.querySelectorAll('[data-preset]')) {
        button.addEventListener('click', () => setLight(presets[button.dataset.preset]));
    }
    depth.addEventListener('input', () => setLight([state.position[0], state.position[1], depth.valueAsNumber]));
    radius.addEventListener('input', () => {
        state.radius = radius.valueAsNumber;
        updateControls();
        invalidate();
    });
    intensity.addEventListener('input', () => {
        state.intensity = intensity.valueAsNumber;
        updateControls();
        invalidate();
    });
    color.addEventListener('input', () => {
        state.hexColor = color.value;
        state.color = colorToLinear(color.value);
        invalidate();
    });
    for (const button of modes) {
        button.addEventListener('click', () => {
            state.mode = Number(button.dataset.mode);
            updateControls();
            invalidate();
        });
    }
    document.querySelector('#reset').addEventListener('click', () => {
        state = resetState();
        updateControls();
        invalidate();
    });

    function moveLight(event) {
        const { left, top, width, height } = canvas.getBoundingClientRect();
        const z = state.position[2];
        const toWorld = 2 * cameraTanHalfFov * (cameraZ - z) / Math.min(width, height);
        setLight([
            (event.clientX - left - width / 2) * toWorld,
            cameraY - (event.clientY - top - height / 2) * toWorld,
            z,
        ]);
    }

    canvas.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        canvas.setPointerCapture(event.pointerId);
        moveLight(event);
    });
    canvas.addEventListener('pointermove', (event) => {
        if (canvas.hasPointerCapture(event.pointerId)) moveLight(event);
    });
    canvas.addEventListener('keydown', (event) => {
        const offset = {
            ArrowLeft: [-1, 0],
            ArrowRight: [1, 0],
            ArrowDown: [0, -1],
            ArrowUp: [0, 1],
        }[event.key];
        if (!offset) return;
        event.preventDefault();
        const step = event.shiftKey ? 0.12 : 0.04;
        setLight([state.position[0] + offset[0] * step, state.position[1] + offset[1] * step, state.position[2]]);
    });

    new ResizeObserver(invalidate).observe(canvas);
    updateControls();
    invalidate();
}

start().catch(reportFailure);
