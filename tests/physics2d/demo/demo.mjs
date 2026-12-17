import { createScenario, drawScenario } from './scenarios.mjs';
import { predictTrajectory } from './trajectory.mjs';
import { createCargoCourse } from './cargo-course.mjs';
import { createProbeCourse } from './probe-course.mjs';
import { createBoxAngleLab, createIntersectionLab } from './geometry-lab.mjs';

const status = document.getElementById('status');
const backendSelect = document.getElementById('backend');
const scenarioSelect = document.getElementById('scenario');
const shapeSelect = document.getElementById('shape');
const castButton = document.getElementById('cast');
const dropButton = document.getElementById('drop');
const resetButton = document.getElementById('reset');
const view = document.getElementById('view');
const ctx = view.getContext('2d');
const simulation = document.getElementById('simulation');
const courseTabs = document.querySelectorAll('.course-tab');
const geometryReadout = document.getElementById('geometry-readout');
const intersectionPreset = document.getElementById('intersection-preset');

const url = new URL(location.href);
const requestedBackend = url.searchParams.get('backend');
const backend = ['v2', 'builtin'].includes(requestedBackend) ? requestedBackend : 'v3';
const backendIDs = { v2: 'box2d-wasm', v3: 'box2d-v3', builtin: 'builtin' };
const embedded = url.searchParams.get('embed') === '1' && window.parent !== window;
document.body.classList.toggle('embedded', embedded);
const courseDescriptions = {
    cargo: {
        title: '货运站',
        mission: '发车后由传送带运货。锁扣受力越过阈值时开闸，进收货区即完成。也可以补推或手动开闸。',
        shared: '两版共用带速、开闸阈值、手动开闸和 Sensor 收货规则。',
        advanced: 'v3 · 表面带速、关节过载事件和撞击测量由引擎提供。可另开滚动阻力及 Y 轴导向。',
        legacy: 'v2 · 接触回调设置带速，脚本读锁扣反作用力开闸，并按接触速度估算撞击。',
        keys: '空格发车或补推，G 开闸，R 重置。',
    },
    probe: {
        title: '狭道救援',
        mission: '点击地图选择目标，分段穿过障碍，先接上救援标记，再进入停靠区。',
        shared: '两版共有 · 射线、实体碰撞、刚体运动、Sensor 救援与停靠',
        advanced: 'v3 · 胶囊碰撞体，按胶囊、圆形或盒形的体积预测通行并停车',
        legacy: 'v2 · 用射线查看中心路线，遇到障碍由箱形碰撞体实际拦截。',
        keys: '点击画布设目标，空格驶向目标，R 重置。',
    },
};
const probes = {
    circle: { type: 'circle', radius: 16 },
    box: { type: 'box', size: { width: 26, height: 40 } },
    capsule: { type: 'capsule', radius: 14, height: 52 },
};
const actorStart = { x: 536, y: 245 };
const actorRadius = 18;
const actorHeight = 72;
const trajectoryBoxes = [
    { x: 320, y: 30, width: 596, height: 22, restitution: 0.6 },
    { x: 382, y: 102, width: 132, height: 18, angle: -14, restitution: 0.6 },
    { x: 550, y: 107, width: 22, height: 132, restitution: 0.7 },
];

function readNumber (id) {
    const input = document.getElementById(id);
    const value = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : Number(input.defaultValue);
    const normalized = Math.min(Number(input.max), Math.max(Number(input.min), value));
    input.value = String(normalized);
    return normalized;
}

function renderShape (name, x, y, color, opacity) {
    const positionY = view.height - y;
    ctx.save();
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (name === 'circle') {
        ctx.arc(x, positionY, probes.circle.radius, 0, Math.PI * 2);
    } else if (name === 'capsule') {
        ctx.roundRect(x - probes.capsule.radius, positionY - probes.capsule.height / 2,
            probes.capsule.radius * 2, probes.capsule.height, probes.capsule.radius);
    } else if (name === 'actor-capsule') {
        ctx.roundRect(x - actorRadius, positionY - actorHeight / 2, actorRadius * 2, actorHeight, actorRadius);
    } else {
        const { width, height } = name === 'actor-box' ? { width: actorRadius * 2, height: actorHeight } : probes.box.size;
        ctx.rect(x - width / 2, positionY - height / 2, width, height);
    }
    ctx.globalAlpha = opacity;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.stroke();
    ctx.restore();
}

async function start () {
    const cc = await import(`./${backend}/cc.js`);
    const pathStart = new cc.Vec2(70, 92);
    const pathEnd = new cc.Vec2(490, 92);
    await cc.game.init({ debugMode: cc.DebugMode.WARN, overrideSettings: { rendering: { renderMode: 3 } } });
    const expected = backendIDs[backend];
    if (cc.selector.id !== expected) throw new Error(`Expected ${expected}, got ${cc.selector.id}`);

    const physics = cc.PhysicsSystem2D.instance;
    let scene;
    let obstacle;
    let floor;
    let model;
    let course;
    let geometry;
    let prediction;
    let pool;
    let generation = 0;

    function openScene (name) {
        scene = new cc.Scene(name);
        cc.director.runSceneImmediate(scene);
        physics.resetAccumulator();
        physics.gravity = new cc.Vec2(0, -320);
        physics.collisionMatrix[1] = -1;
        if (physics.supportsSolverOption('restitutionThreshold')) {
            physics.configureSolver({ restitutionThreshold: 1, solverSubStepCount: 4 });
        }
    }

    const addBox = (name, x, y, width, height) => {
        const node = new cc.Node(name);
        node.setPosition(x, y, 0);
        scene.addChild(node);
        const shape = node.addComponent(cc.BoxCollider2D);
        shape.size.set(width, height);
        shape.apply();
        return shape;
    };
    let actor;
    let dropFrame = 0;
    let sweep;

    function render () {
        ctx.fillStyle = '#142236';
        ctx.fillRect(0, 0, view.width, view.height);
        ctx.strokeStyle = '#22344b';
        ctx.lineWidth = 1;
        for (let x = 20; x < view.width; x += 20) {
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, view.height);
            ctx.stroke();
        }
        for (let y = 20; y < view.height; y += 20) {
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(view.width, y);
            ctx.stroke();
        }
        if (geometry) {
            geometry.draw(ctx, view);
            return;
        }
        if (course) {
            course.draw(ctx, view);
            return;
        }
        if (model) {
            drawScenario(ctx, view, model);
            return;
        }
        if (scenarioSelect.value === 'worker') {
            for (const box of trajectoryBoxes) {
                ctx.save();
                ctx.translate(box.x, view.height - box.y);
                ctx.rotate(-(box.angle ?? 0) * Math.PI / 180);
                ctx.fillStyle = '#526e89';
                ctx.fillRect(-box.width / 2, -box.height / 2, box.width, box.height);
                ctx.restore();
            }
            if (prediction) {
                ctx.strokeStyle = '#88f0d7';
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.moveTo(prediction[0], view.height - prediction[1]);
                for (let i = 2; i < prediction.length; i += 2) ctx.lineTo(prediction[i], view.height - prediction[i + 1]);
                ctx.stroke();
            }
            return;
        }
        for (const [collider, color] of [[obstacle, '#c77951'], [floor, '#516e89']]) {
            const bounds = collider.worldAABB;
            ctx.fillStyle = color;
            ctx.fillRect(bounds.x, view.height - bounds.yMax, bounds.width, bounds.height);
        }

        ctx.strokeStyle = '#8ea9c2';
        ctx.setLineDash([6, 6]);
        ctx.beginPath();
        ctx.moveTo(pathStart.x, view.height - pathStart.y);
        ctx.lineTo(pathEnd.x, view.height - pathEnd.y);
        ctx.stroke();
        ctx.setLineDash([]);

        const shape = sweep?.shape ?? shapeSelect.value;
        if (shape !== 'ray') renderShape(shape, pathStart.x, pathStart.y, '#7bcfc3', 0.18);
        if (sweep) {
            const { hit } = sweep;
            const fraction = hit?.fraction ?? 1;
            const endX = pathStart.x + (pathEnd.x - pathStart.x) * fraction;
            ctx.strokeStyle = hit ? '#f6c575' : '#86e6d3';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(pathStart.x, view.height - pathStart.y);
            ctx.lineTo(endX, view.height - pathEnd.y);
            ctx.stroke();
            if (shape !== 'ray') renderShape(shape, endX, pathEnd.y, ctx.strokeStyle, 0.16);
            if (hit) {
                const { point, normal } = hit;
                ctx.fillStyle = '#f6c575';
                ctx.beginPath();
                ctx.arc(point.x, view.height - point.y, 3.5, 0, Math.PI * 2);
                ctx.fill();
                ctx.beginPath();
                ctx.moveTo(point.x, view.height - point.y);
                ctx.lineTo(point.x + normal.x * 22, view.height - point.y - normal.y * 22);
                ctx.stroke();
            }
        }
        if (actor) {
            const { x, y } = actor.node.worldPosition;
            renderShape(backend === 'v3' ? 'actor-capsule' : 'actor-box', x, y, '#a3aaff', 0.38);
            status.dataset.bodyY = y.toFixed(2);
        }
    }

    function clearActor () {
        cancelAnimationFrame(dropFrame);
        if (actor) {
            actor.node.removeFromParent();
            actor.node.destroy();
            actor = undefined;
        }
        delete status.dataset.bodyY;
        delete status.dataset.landed;
    }

    function reset () {
        clearActor();
        sweep = undefined;
        delete status.dataset.hit;
        status.textContent = backend === 'v3'
            ? '先比较射线和有宽度的扫掠，再落下胶囊观察它与地面的接触。'
            : '旧 Box2D 可验证射线和箱形刚体。胶囊与形状扫掠在 v3 模式中可用。';
        render();
    }

    function readScenarioOptions () {
        return {
            restitution: readNumber('restitution'),
            friction: readNumber('friction'),
            threshold: readNumber('threshold'),
            substeps: Math.round(readNumber('substeps')),
            frequency: readNumber('frequency'),
            direction: Number(document.getElementById('motor-direction').value),
            blocked: document.getElementById('gate-mask').checked,
            sensor: document.getElementById('sensor-mode').checked,
            axisLock: document.getElementById('axis-lock').value,
            transferShape: document.getElementById('transfer-shape').checked,
            beltSpeed: readNumber('belt-speed'),
            frictionMix: document.getElementById('friction-mix').value,
            hitThreshold: readNumber('hit-threshold'),
            breakForce: readNumber('break-force'),
        };
    }

    function openCourse (key) {
        if (key === 'cargo') {
            course = createCargoCourse(cc, scene, {
                beltSpeed: readNumber('cargo-belt'),
                breakForce: readNumber('cargo-break'),
                rollingResistance: readNumber('cargo-rolling'),
                guided: document.getElementById('cargo-guide').checked,
            });
        } else {
            course = createProbeCourse(cc, scene, {
                shape: document.getElementById('probe-shape').value,
                assist: document.getElementById('probe-assist').checked,
            });
        }
        const fixedStep = 1 / 60;
        let lastFrame;
        let elapsed = fixedStep;
        function frame (now) {
            if (lastFrame !== undefined) elapsed += Math.min((now - lastFrame) / 1000, 0.1);
            lastFrame = now;
            while (elapsed >= fixedStep) {
                cc.director.tick(fixedStep);
                course.tick?.(fixedStep);
                elapsed -= fixedStep;
            }
            const { text, ...values } = key === 'cargo' ? course.update() : course.snapshot();
            Object.assign(status.dataset, values);
            if (status.textContent !== text) status.textContent = text;
            render();
            dropFrame = requestAnimationFrame(frame);
        }
        dropFrame = requestAnimationFrame(frame);
    }

    function courseAction (action, value) {
        if (action === 'reset') {
            if (value && scenarioSelect.value === 'cargo') {
                if (Number.isFinite(value.beltSpeed)) document.getElementById('cargo-belt').value = value.beltSpeed;
                if (Number.isFinite(value.breakForce)) document.getElementById('cargo-break').value = value.breakForce;
            }
            selectScenario();
        } else if (course && scenarioSelect.value === 'cargo') {
            if (action === 'launch') course.launch(value ?? readNumber('cargo-power'));
            if (action === 'release') course.releaseGate();
        } else if (course && scenarioSelect.value === 'probe') {
            if (action === 'shape' && physics.supportsShapeCast) document.getElementById('probe-shape').value = value;
            course.action(action, value);
        }
    }

    function updateCourseUI (key) {
        const description = courseDescriptions[key];
        simulation.classList.toggle('is-course', Boolean(description));
        simulation.dataset.course = description ? key : '';
        document.getElementById('stage-header').hidden = !description;
        document.getElementById('play-controls').hidden = !description;
        for (const tab of courseTabs) tab.setAttribute('aria-pressed', String(tab.dataset.course === key));
        document.getElementById('compare-link').href = `./compare.html?scenario=${description ? key : 'cargo'}`;
        if (!description) return;
        document.getElementById('course-title').textContent = description.title;
        document.getElementById('course-backend').textContent = `Box2D ${backend} WASM`;
        document.getElementById('mission').textContent = description.mission;
        document.getElementById('course-shared').textContent = description.shared;
        document.getElementById('course-special').textContent = backend === 'v3' ? description.advanced : description.legacy;
        document.getElementById('course-keys').textContent = description.keys;
    }

    function readAngles () {
        return { angleA: readNumber('angle-a'), angleB: readNumber('angle-b'), nodeAngle: readNumber('angle-node') };
    }

    function refreshGeometry () {
        const { text, readout, ...values } = geometry.snapshot();
        Object.assign(status.dataset, values);
        status.textContent = text;
        geometryReadout.textContent = readout;
        geometryReadout.hidden = !readout;
        render();
    }

    function selectScenario () {
        generation++;
        clearActor();
        prediction = undefined;
        sweep = undefined;
        model = undefined;
        course = undefined;
        geometry = undefined;
        geometryReadout.hidden = true;
        for (const key of Object.keys(status.dataset)) {
            if (key !== 'backend') delete status.dataset[key];
        }
        document.getElementById('worker-run').disabled = false;
        const key = scenarioSelect.value;
        view.dataset.experiment = key;
        for (const panel of document.querySelectorAll('.panel')) panel.hidden = panel.id !== `${key}-panel`;
        updateCourseUI(key);
        status.dataset.scenario = key;
        openScene(key);
        if (Object.hasOwn(courseDescriptions, key)) {
            status.textContent = '正在准备关卡…';
            openCourse(key);
        } else if (key === 'intersections') {
            geometry = createIntersectionLab(cc, scene, intersectionPreset.value);
            refreshGeometry();
        } else if (key === 'box-angles') {
            geometry = createBoxAngleLab(cc, scene, readAngles());
            cc.director.tick(1 / 30);
            refreshGeometry();
        } else if (key === 'query') {
            obstacle = addBox('偏离中心线的障碍', 270, 124, 80, 36);
            floor = addBox('地面', 320, 35, 580, 28);
            cc.director.tick(1 / 60);
            reset();
        } else {
            if (key !== 'worker') model = createScenario(cc, scene, key, readScenarioOptions());
            status.textContent = key === 'worker' ? '调整发射参数，对比同一份快照在主线程和实际 Worker 中的结果。' : '调整参数后运行实验。';
            render();
        }
        status.dataset.ready = 'true';
    }

    function runScenario () {
        selectScenario();
        let frame = 0;
        function step () {
            cc.director.tick(1 / 60);
            model.advance?.(frame);
            const { text, ...values } = model.update();
            Object.assign(status.dataset, values);
            status.textContent = text;
            render();
            if (++frame < model.steps) dropFrame = requestAnimationFrame(step);
            else status.dataset.finished = 'true';
        }
        dropFrame = requestAnimationFrame(step);
    }

    async function runWorkerComparison () {
        selectScenario();
        const request = generation;
        const button = document.getElementById('worker-run');
        button.disabled = true;
        status.textContent = '正在对比主线程和 Worker 的预测…';
        const angle = readNumber('launch-angle') * Math.PI / 180;
        const speed = readNumber('launch-speed');
        const snapshot = {
            gravity: { x: 0, y: -320 },
            body: { x: 62, y: 94, vx: speed * Math.cos(angle), vy: speed * Math.sin(angle), radius: 11, restitution: 0.65 },
            boxes: trajectoryBoxes,
            steps: 240,
            sampleEvery: 4,
            repetitions: 64,
        };
        let workerFrames = 0;
        let workerFrame = 0;
        const countWorkerFrame = () => {
            workerFrames++;
            workerFrame = requestAnimationFrame(countWorkerFrame);
        };
        try {
            pool ??= new cc.WorkerPool(new URL('./trajectory-worker.mjs', import.meta.url).href, {
                maxWorkers: 1,
                idleReleaseAfter: 0,
                timeout: 10000,
            });
            const started = performance.now();
            workerFrame = requestAnimationFrame(countWorkerFrame);
            const worker = await pool.run([snapshot]);
            const roundTrip = performance.now() - started;
            cancelAnimationFrame(workerFrame);
            if (request !== generation) return;
            const main = await predictTrajectory(snapshot);
            if (request !== generation) return;
            const equal = main.firstContactStep === worker.firstContactStep && main.points.length === worker.points.length
                && main.points.every((point, index) => point === worker.points[index]);
            prediction = worker.points;
            Object.assign(status.dataset, {
                workerBackend: pool.backend,
                equal: String(equal),
                firstContactStep: String(worker.firstContactStep),
                mainCompute: main.computeMs.toFixed(2),
                workerCompute: worker.computeMs.toFixed(2),
                roundTrip: roundTrip.toFixed(2),
                workerFrames: String(workerFrames),
                finished: 'true',
            });
            status.textContent = `轨迹 ${equal ? '一致' : '不同'} · 首次接触第 ${worker.firstContactStep ?? '—'} 步 · ${snapshot.repetitions} 次预测。`
                + ` 主线程计算 ${main.computeMs.toFixed(1)} ms · Worker 计算 ${worker.computeMs.toFixed(1)} ms · 往返 ${roundTrip.toFixed(1)} ms`
                + ` · 等待 Worker 时页面执行 ${workerFrames} 次动画帧回调`;
            render();
        } catch (error) {
            if (request !== generation) return;
            status.dataset.error = 'true';
            status.textContent = `Worker 对比失败：${error.message}`;
        } finally {
            cancelAnimationFrame(workerFrame);
            if (request === generation) button.disabled = false;
        }
    }

    castButton.onclick = () => {
        clearActor();
        const shape = shapeSelect.value;
        const hits = shape === 'ray' ? physics.raycast(pathStart, pathEnd) : physics.shapeCast(probes[shape], pathStart, pathEnd);
        const hit = hits[0];
        sweep = { shape, hit };
        status.dataset.hit = String(Boolean(hit));
        status.textContent = hit
            ? `命中 ${hit.collider.node.name} · 位移 ${(hit.fraction * 100).toFixed(1)}% · 法线 (${hit.normal.x.toFixed(2)}, ${hit.normal.y.toFixed(2)})`
            : '未命中。中心路径上没有障碍。';
        render();
    };

    dropButton.onclick = () => {
        clearActor();
        sweep = undefined;
        delete status.dataset.hit;
        const node = new cc.Node(backend === 'v3' ? '动态胶囊' : '动态箱形');
        node.setPosition(actorStart.x, actorStart.y, 0);
        scene.addChild(node);
        actor = node.addComponent(cc.RigidBody2D);
        actor.fixedRotation = true;
        actor.enabledContactListener = true;
        const collider = node.addComponent(backend === 'v3' ? cc.CapsuleCollider2D : cc.BoxCollider2D);
        if (backend === 'v3') {
            collider.radius = actorRadius;
            collider.height = actorHeight;
        } else {
            collider.size.set(actorRadius * 2, actorHeight);
        }
        collider.apply();
        status.textContent = `${node.name}下落中…`;
        collider.on(cc.Contact2DType.BEGIN_CONTACT, (_self, other) => {
            if (other !== floor) return;
            status.dataset.landed = 'true';
            status.textContent = `${node.name}已接触地面 · 收到 BEGIN_CONTACT`;
        });
        let frame = 0;
        function step () {
            cc.director.tick(1 / 60);
            render();
            if (++frame < 150) dropFrame = requestAnimationFrame(step);
        }
        dropFrame = requestAnimationFrame(step);
    };

    resetButton.onclick = selectScenario;
    shapeSelect.onchange = reset;
    scenarioSelect.onchange = selectScenario;
    for (const tab of courseTabs) {
        tab.onclick = () => {
            if (scenarioSelect.value === tab.dataset.course) return;
            scenarioSelect.value = tab.dataset.course;
            selectScenario();
        };
        tab.disabled = false;
    }
    document.getElementById('cargo-launch').onclick = () => courseAction('launch');
    document.getElementById('cargo-release').onclick = () => courseAction('release');
    for (const id of ['cargo-belt', 'cargo-break', 'cargo-rolling', 'cargo-guide']) {
        document.getElementById(id).onchange = selectScenario;
    }
    document.getElementById('probe-move').onclick = () => courseAction('move');
    document.getElementById('probe-scan').onclick = () => courseAction('scan');
    document.getElementById('probe-shape').onchange = ({ target }) => courseAction('shape', target.value);
    document.getElementById('probe-assist').onchange = ({ target }) => courseAction('assist', target.checked);
    function pointerToScene ({ clientX, clientY }) {
        const rect = view.getBoundingClientRect();
        return { x: (clientX - rect.left) / rect.width * view.width, y: (1 - (clientY - rect.top) / rect.height) * view.height };
    }

    view.onclick = (event) => {
        if (!course || scenarioSelect.value !== 'probe') return;
        const value = pointerToScene(event);
        if (embedded) window.parent.postMessage({ type: 'physics-course-aim', value }, location.origin);
        else courseAction('aim', value);
    };
    function dragOutline (event) {
        const point = pointerToScene(event);
        geometry.moveB(point.x, point.y);
        refreshGeometry();
    }

    view.onpointerdown = (event) => {
        if (!geometry?.moveB || event.button !== 0) return;
        view.setPointerCapture(event.pointerId);
        dragOutline(event);
    };
    view.onpointermove = (event) => {
        if (geometry?.moveB && view.hasPointerCapture(event.pointerId)) dragOutline(event);
    };
    intersectionPreset.onchange = selectScenario;
    for (const id of ['angle-a', 'angle-b', 'angle-node']) {
        document.getElementById(id).onchange = () => {
            if (!geometry?.setAngles) return;
            geometry.setAngles(readAngles());
            cc.director.tick(1 / 30);
            refreshGeometry();
        };
    }
    if (embedded) {
        window.addEventListener('message', (event) => {
            if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== 'physics-course-action') return;
            const { action, value } = event.data;
            if (['reset', 'launch', 'release', 'aim', 'move', 'scan', 'shape'].includes(action)) courseAction(action, value);
        });
    } else {
        window.addEventListener('keydown', (event) => {
            if (!course || event.repeat || event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey) return;
            const target = event.target instanceof HTMLElement ? event.target : null;
            if (target?.closest('input,select,textarea,[contenteditable=true]')) return;
            const key = event.key.toLowerCase();
            if (key === ' ') {
                if (target?.closest('button,a')) return;
                event.preventDefault();
                courseAction(scenarioSelect.value === 'cargo' ? 'launch' : 'move');
            } else if (key === 'r') {
                courseAction('reset');
            } else if (key === 'g' && scenarioSelect.value === 'cargo') {
                courseAction('release');
            }
        });
    }
    for (const key of ['materials', 'joints', 'filters', 'compound', 'surface', 'break']) {
        document.getElementById(`${key}-run`).onclick = runScenario;
    }
    document.getElementById('worker-run').onclick = runWorkerComparison;
    addEventListener('pagehide', () => pool?.terminate(), { once: true });
    backendSelect.value = backend;
    backendSelect.onchange = () => {
        url.searchParams.set('backend', backendSelect.value);
        url.searchParams.set('scenario', scenarioSelect.value);
        location.href = url;
    };
    for (const option of shapeSelect.options) option.disabled = option.value !== 'ray' && !physics.supportsShapeCast;
    if (!physics.supportsShapeCast) shapeSelect.value = 'ray';
    document.getElementById('threshold').disabled = !physics.supportsSolverOption('restitutionThreshold');
    document.getElementById('substeps').disabled = !physics.supportsSolverOption('solverSubStepCount');
    document.getElementById('axis-lock').disabled = !physics.supportsMotionLocks;
    scenarioSelect.querySelector('[value="surface"]').disabled = !physics.supportsSurfaceMaterial || !physics.supportsHitEvents;
    scenarioSelect.querySelector('[value="break"]').disabled = !physics.supportsJointBreakEvents;
    document.getElementById('cargo-advanced').hidden = !physics.supportsSurfaceMaterial;
    for (const control of document.querySelectorAll('#cargo-advanced input')) control.disabled = !physics.supportsSurfaceMaterial;
    const probeShape = document.getElementById('probe-shape');
    const probeAssist = document.getElementById('probe-assist');
    probeShape.disabled = !physics.supportsShapeCast;
    probeAssist.disabled = !physics.supportsShapeCast;
    if (probeShape.disabled) {
        probeShape.value = 'box';
        probeAssist.checked = false;
    }
    if (backend === 'v2') {
        dropButton.textContent = '落下箱形';
        scenarioSelect.querySelector('[value="worker"]').disabled = true;
    }
    if (backend === 'builtin') {
        for (const option of scenarioSelect.options) option.disabled = option.value !== 'intersections';
        for (const tab of courseTabs) tab.disabled = true;
    }
    scenarioSelect.querySelector('[value="intersections"]').disabled = !physics.supportsColliderIntersections;
    for (const control of [backendSelect, scenarioSelect, shapeSelect, castButton, dropButton, resetButton]) control.disabled = false;
    status.dataset.backend = expected;
    const requested = Array.from(scenarioSelect.options).find((option) => option.value === url.searchParams.get('scenario') && !option.disabled);
    scenarioSelect.value = requested?.value ?? (backend === 'builtin' ? 'intersections' : 'cargo');
    selectScenario();
    if (embedded) {
        window.parent.postMessage({ type: 'physics-course-ready', scenario: scenarioSelect.value }, location.origin);
    }
}

start().catch((error) => {
    status.dataset.error = 'true';
    status.textContent = `加载失败：${error.message}`;
    console.error(error);
});
