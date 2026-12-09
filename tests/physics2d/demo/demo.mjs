const status = document.getElementById('status');
const backendSelect = document.getElementById('backend');
const shapeSelect = document.getElementById('shape');
const castButton = document.getElementById('cast');
const dropButton = document.getElementById('drop');
const resetButton = document.getElementById('reset');
const view = document.getElementById('view');
const ctx = view.getContext('2d');

const url = new URL(location.href);
const backend = url.searchParams.get('backend') === 'v2' ? 'v2' : 'v3';
const pathStart = { x: 70, y: 92 };
const pathEnd = { x: 490, y: 92 };
const probes = {
    circle: { type: 'circle', radius: 16 },
    box: { type: 'box', size: { width: 26, height: 40 } },
    capsule: { type: 'capsule', radius: 14, height: 52 },
};
const actorStart = { x: 536, y: 245 };
const actorRadius = 18;
const actorHeight = 72;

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
    const cc = backend === 'v3' ? await import('./v3/cc.js') : await import('./v2/cc.js');
    await cc.game.init({ debugMode: cc.DebugMode.WARN, overrideSettings: { rendering: { renderMode: 3 } } });
    const expected = backend === 'v3' ? 'box2d-v3' : 'box2d-wasm';
    if (cc.selector.id !== expected) throw new Error(`Expected ${expected}, got ${cc.selector.id}`);

    const physics = cc.PhysicsSystem2D.instance;
    const scene = new cc.Scene('Physics 2D Demo');
    cc.director.runSceneImmediate(scene);
    physics.gravity = new cc.Vec2(0, -320);

    const addBox = (name, x, y, width, height) => {
        const node = new cc.Node(name);
        node.setPosition(x, y, 0);
        scene.addChild(node);
        const shape = node.addComponent(cc.BoxCollider2D);
        shape.size.set(width, height);
        shape.apply();
        return shape;
    };
    const obstacle = addBox('偏离中心线的障碍', 270, 124, 80, 36);
    const floor = addBox('地面', 320, 35, 580, 28);
    cc.director.tick(1 / 60);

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

    resetButton.onclick = reset;
    shapeSelect.onchange = reset;
    backendSelect.value = backend;
    backendSelect.onchange = () => {
        url.searchParams.set('backend', backendSelect.value);
        location.href = url;
    };
    for (const option of shapeSelect.options) option.disabled = option.value !== 'ray' && !physics.supportsShapeCast;
    if (!physics.supportsShapeCast) shapeSelect.value = 'ray';
    if (backend === 'v2') dropButton.textContent = '落下箱形';
    for (const control of [backendSelect, shapeSelect, castButton, dropButton, resetButton]) control.disabled = false;
    status.dataset.backend = expected;
    reset();
}

start().catch((error) => {
    status.dataset.error = 'true';
    status.textContent = `加载失败：${error.message}`;
    console.error(error);
});
