const scenario = document.getElementById('compare-scenario');
const power = document.getElementById('compare-power');
const belt = document.getElementById('compare-belt');
const breakForce = document.getElementById('compare-break-force');
const shape = document.getElementById('compare-shape');
const primary = document.getElementById('compare-primary');
const secondary = document.getElementById('compare-secondary');
const reset = document.getElementById('compare-reset');
const status = document.getElementById('compare-status');
const frames = [document.getElementById('compare-v2'), document.getElementById('compare-v3')];
const controls = [primary, secondary, reset, shape, belt, breakForce];
const ready = new Set();
const url = new URL(location.href);
scenario.value = url.searchParams.get('scenario') === 'probe' ? 'probe' : 'cargo';

function send (action, value) {
    if (ready.size !== frames.length) return;
    for (const frame of frames) {
        frame.contentWindow.postMessage({ type: 'physics-course-action', action, value }, location.origin);
    }
}

function readNumber (input) {
    const value = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : Number(input.defaultValue);
    const normalized = Math.min(Number(input.max), Math.max(Number(input.min), value));
    input.value = String(normalized);
    return normalized;
}

function resetBoth () {
    const parameters = scenario.value === 'cargo' ? { beltSpeed: readNumber(belt), breakForce: readNumber(breakForce) } : undefined;
    send('reset', parameters);
}

function load () {
    ready.clear();
    const cargo = scenario.value === 'cargo';
    primary.textContent = cargo ? '同时发车 / 补推' : '同时驶向目标';
    secondary.textContent = cargo ? '同时手动开闸' : '同时扫描';
    for (const id of ['compare-power-label', 'compare-belt-label', 'compare-break-force-label', 'compare-cargo-methods']) {
        document.getElementById(id).hidden = !cargo;
    }
    document.getElementById('compare-shape-label').hidden = cargo;
    shape.value = 'capsule';
    document.getElementById('compare-instructions').textContent = cargo
        ? '两侧共用带速、过载开闸阈值和收货规则。阈值 0 关闭过载开闸，改带速或阈值会同步重置。对照关闭滚动阻力和轴向导向。'
        : '默认目标在狭道另一侧。直接驶向目标观察两边停在哪里，再点击任意画布同步设置下一段目标。';
    document.getElementById('single-link').href = `./index.html?scenario=${scenario.value}`;
    status.textContent = '正在加载两套物理后端…';
    for (const control of controls) control.disabled = true;
    url.searchParams.set('scenario', scenario.value);
    history.replaceState(null, '', url);
    for (const [index, frame] of frames.entries()) {
        const backend = index === 0 ? 'v2' : 'v3';
        frame.src = `./index.html?backend=${backend}&scenario=${scenario.value}&embed=1`;
    }
}

window.addEventListener('message', (event) => {
    if (event.origin !== location.origin) return;
    const frame = frames.find((entry) => entry.contentWindow === event.source);
    if (!frame) return;
    if (event.data?.type === 'physics-course-ready' && event.data.scenario === scenario.value) {
        if (ready.has(frame)) return;
        ready.add(frame);
        if (ready.size === frames.length) {
            if (scenario.value === 'cargo') resetBoth();
            for (const control of controls) control.disabled = false;
            status.textContent = '两边已就绪';
        }
    } else if (event.data?.type === 'physics-course-aim' && scenario.value === 'probe') {
        const point = event.data.value;
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
        send('aim', point);
    }
});

scenario.onchange = load;
primary.onclick = () => {
    if (scenario.value === 'cargo') {
        send('launch', readNumber(power));
    } else {
        send('move');
    }
};
secondary.onclick = () => send(scenario.value === 'cargo' ? 'release' : 'scan');
reset.onclick = resetBoth;
belt.onchange = resetBoth;
breakForce.onchange = resetBoth;
shape.onchange = () => send('shape', shape.value);
load();
