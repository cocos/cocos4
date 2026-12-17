const start = { x: 76, y: 163 };
const dock = { x: 550, y: 163 };
const beacon = { x: 310, y: 221 };
const waypoints = [{ x: 310, y: 120 }, beacon, dock];
const walls = [
    { x: 320, y: 48, width: 580, height: 12 },
    { x: 320, y: 312, width: 580, height: 12 },
    { x: 36, y: 180, width: 12, height: 264 },
    { x: 604, y: 180, width: 12, height: 264 },
];
const fins = [
    { x: 232, y: 196, width: 34, height: 30, name: '上侧凸齿' },
    { x: 392, y: 114, width: 32, height: 66, name: '下侧凸齿' },
];
const profiles = {
    circle: { type: 'circle', radius: 14 },
    box: { type: 'box', size: { width: 28, height: 52 } },
    capsule: { type: 'capsule', radius: 14, height: 52 },
};
const labels = { circle: '圆形', box: '盒形', capsule: '胶囊' };
const obstaclesGroup = 2;
const vesselGroup = 4;
const triggerGroup = 8;
const speed = 5.5;
const clearance = 6;

export function createProbeCourse (cc, scene, options = {}) {
    const physics = cc.PhysicsSystem2D.instance;
    const v3 = physics.supportsShapeCast;
    physics.gravity = new cc.Vec2(0, 0);
    physics.collisionMatrix[obstaclesGroup] = vesselGroup;
    physics.collisionMatrix[vesselGroup] = obstaclesGroup | triggerGroup;
    physics.collisionMatrix[triggerGroup] = vesselGroup;

    const obstacles = new Set([...walls, ...fins].map((rect) => addBox(rect, obstaclesGroup)));
    const rescueZone = addBox({ ...beacon, width: 42, height: 36, name: '待救信标' }, triggerGroup, true);
    const dockZone = addBox({ ...dock, width: 70, height: 65, name: '返航泊位' }, triggerGroup, true);
    const vessel = new cc.Node('救援艇');
    vessel.setPosition(start.x, start.y, 0);
    scene.addChild(vessel);
    const body = vessel.addComponent(cc.RigidBody2D);
    body.fixedRotation = true;
    body.enabledContactListener = true;
    body.gravityScale = 0;
    body.allowSleep = false;

    let collider;
    const defaultShape = v3 ? 'capsule' : 'box';
    let shape = v3 && Object.hasOwn(profiles, options.shape) ? options.shape : defaultShape;
    let assist = v3 && options.assist !== false;
    let aim = { ...dock };
    let plan;
    let destination;
    let heading;
    let rescued = false;
    let docked = false;
    let atDock = false;
    let hits = 0;
    let interrupted = false;
    let guarded = false;
    let reason = '点击航道里的目标位置，再执行航行。';
    const trail = [];

    function addBox (rect, group, sensor = false) {
        const node = new cc.Node(rect.name || '航道围栏');
        node.setPosition(rect.x, rect.y, 0);
        scene.addChild(node);
        const box = node.addComponent(cc.BoxCollider2D);
        box.size.set(rect.width, rect.height);
        box.group = group;
        box.sensor = sensor;
        box.friction = 0.1;
        box.apply();
        return box;
    }

    function installShape () {
        if (collider) {
            collider.enabled = false;
            collider.destroy();
        }
        const profile = profiles[shape];
        if (shape === 'capsule') {
            collider = vessel.addComponent(cc.CapsuleCollider2D);
            collider.radius = profile.radius;
            collider.height = profile.height;
        } else if (shape === 'circle') {
            collider = vessel.addComponent(cc.CircleCollider2D);
            collider.radius = profile.radius;
        } else {
            collider = vessel.addComponent(cc.BoxCollider2D);
            collider.size.set(profile.size.width, profile.size.height);
        }
        collider.group = vesselGroup;
        collider.friction = 0.1;
        collider.apply();
        collider.on(cc.Contact2DType.BEGIN_CONTACT, (_self, other) => {
            if (obstacles.has(other)) {
                hits++;
                if (destination) interrupted = true;
            } else if (other === rescueZone) {
                rescued = true;
            } else if (other === dockZone) {
                atDock = true;
            }
        });
        collider.on(cc.Contact2DType.END_CONTACT, (_self, other) => {
            if (other === dockZone) atDock = false;
        });
    }

    function scan () {
        const { x, y } = vessel.worldPosition;
        const from = new cc.Vec2(x, y);
        const to = new cc.Vec2(aim.x, aim.y);
        const type = cc.ERaycast2DType.Closest;
        const ray = physics.raycast(from, to, type, obstaclesGroup)[0];
        const cast = v3 ? physics.shapeCast(profiles[shape], from, to, type, obstaclesGroup)[0] : undefined;
        plan = { from, to, ray, cast };
    }

    function stop (message) {
        destination = undefined;
        heading = undefined;
        interrupted = false;
        body.linearVelocity = new cc.Vec2(0, 0);
        reason = message;
    }

    function move () {
        if (docked) return;
        scan();
        const { from, to, cast } = plan;
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const length = Math.hypot(dx, dy);
        if (length < 3) return;
        guarded = Boolean(assist && cast);
        const travel = guarded ? Math.max(0, length * cast.fraction - clearance) : length;
        heading = { x: dx / length, y: dy / length };
        if (travel < 3) {
            stop('扫掠已拦停，选一条绕行路线。');
            return;
        }
        destination = { x: from.x + heading.x * travel, y: from.y + heading.y * travel };
        interrupted = false;
        reason = guarded ? '向扫掠安全止点航行。' : '正在航行。';
        body.linearVelocity = new cc.Vec2(heading.x * speed, heading.y * speed);
    }

    function tick () {
        if (!destination) return;
        const { x, y } = vessel.worldPosition;
        if (!trail.length || Math.hypot(x - trail[trail.length - 1].x, y - trail[trail.length - 1].y) > 5) {
            trail.push({ x, y });
            if (trail.length > 90) trail.shift();
        }
        if (interrupted) {
            stop('实际碰撞触发，换个方向绕行。');
            return;
        }
        if ((destination.x - x) * heading.x + (destination.y - y) * heading.y > 2.5) return;
        if (atDock && Math.hypot(x - dock.x, y - dock.y) < 20) {
            docked = rescued;
            stop(docked ? '救援完成，已带信标返航。' : '已到泊位，先回收航道中的信标。');
        } else if (guarded) {
            stop('扫掠已拦停，选一条绕行路线。');
        } else {
            stop(rescued ? '信标已回收，驶向返航泊位。' : '已到达航点，继续驶向待救信标。');
        }
    }

    function action (name, value) {
        switch (name) {
        case 'aim':
            if (!Number.isFinite(value?.x) || !Number.isFinite(value?.y)) return;
            aim = { x: Math.max(54, Math.min(586, value.x)), y: Math.max(82, Math.min(278, value.y)) };
            if (!destination && !docked) reason = '已选航点，执行航行查看结果。';
            scan();
            break;
        case 'move':
            move();
            break;
        case 'scan':
            scan();
            break;
        case 'assist':
            assist = v3 && value === true;
            break;
        case 'shape':
            if (v3 && Object.hasOwn(profiles, value) && value !== shape) {
                stop('艇体已切换，重新选择路线。');
                shape = value;
                guarded = false;
                installShape();
                scan();
            }
            break;
        default:
            break;
        }
    }

    function draw (ctx, view) {
        const screenY = (y) => view.height - y;
        for (const rect of walls) drawRect(ctx, screenY, rect, '#425c76');
        for (const rect of fins) drawRect(ctx, screenY, rect, '#b36e4d');
        drawPad(ctx, screenY, beacon, 42, 36, rescued ? '#587884' : '#f6c575', rescued ? '已回收' : '待救信标');
        drawPad(ctx, screenY, dock, 70, 65, docked ? '#e5c874' : '#78d7ba', docked ? '已返航' : '泊位');

        ctx.save();
        ctx.strokeStyle = '#80bdd0';
        ctx.globalAlpha = 0.45;
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let i = 0; i < trail.length; i++) {
            const point = trail[i];
            if (i === 0) ctx.moveTo(point.x, screenY(point.y));
            else ctx.lineTo(point.x, screenY(point.y));
        }
        ctx.stroke();
        ctx.restore();

        ctx.save();
        ctx.font = '12px system-ui';
        ctx.textAlign = 'center';
        for (let i = 0; i < waypoints.length; i++) {
            const { x, y } = waypoints[i];
            ctx.fillStyle = '#172d44';
            ctx.strokeStyle = '#829fba';
            ctx.beginPath();
            ctx.arc(x, screenY(y), 9, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = '#d7e8f5';
            ctx.fillText(String(i + 1), x, screenY(y) + 4);
        }
        drawRoute(ctx, screenY, plan, shape, v3);
        const { x, y } = vessel.worldPosition;
        drawHull(ctx, screenY, shape, x, y, docked ? '#f5cb6b' : '#91d1ff');
        ctx.restore();
    }

    function snapshot () {
        const { x, y } = vessel.worldPosition;
        const ray = `射线${plan.ray ? `命中${plan.ray.collider.node.name}` : '通过'}`;
        const movement = v3 ? `${labels[shape]}扫掠${plan.cast ? `命中${plan.cast.collider.node.name}` : '通过'}`
            : `${labels[shape]}艇体接触后停船`;
        return {
            text: `${ray} · ${movement} · 接触 ${hits} 次 · ${reason}`,
            rayHit: String(Boolean(plan.ray)),
            castHit: v3 ? String(Boolean(plan.cast)) : 'unsupported',
            guarded: String(guarded),
            hits: String(hits),
            moving: String(Boolean(destination)),
            rescued: String(rescued),
            docked: String(docked),
            x: x.toFixed(1),
            y: y.toFixed(1),
            shape,
            v3: String(v3),
        };
    }

    installShape();
    scan();
    return { action, tick, draw, snapshot };
}

function drawRect (ctx, screenY, rect, color) {
    ctx.fillStyle = color;
    ctx.fillRect(rect.x - rect.width / 2, screenY(rect.y + rect.height / 2), rect.width, rect.height);
}

function drawPad (ctx, screenY, position, width, height, color, label) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.15;
    ctx.fillRect(position.x - width / 2, screenY(position.y + height / 2), width, height);
    ctx.globalAlpha = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(position.x - width / 2, screenY(position.y + height / 2), width, height);
    ctx.textAlign = 'center';
    ctx.font = '12px system-ui';
    ctx.fillText(label, position.x, screenY(position.y + height / 2 + 7));
    ctx.restore();
}

function drawHull (ctx, screenY, shape, x, y, color, opacity = 1) {
    const profile = profiles[shape];
    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.fillStyle = color;
    ctx.beginPath();
    if (shape === 'capsule') {
        ctx.roundRect(x - profile.radius, screenY(y + profile.height / 2), profile.radius * 2, profile.height, profile.radius);
    } else if (shape === 'circle') {
        ctx.arc(x, screenY(y), profile.radius, 0, Math.PI * 2);
    } else {
        ctx.rect(x - profile.size.width / 2, screenY(y + profile.size.height / 2), profile.size.width, profile.size.height);
    }
    ctx.fill();
    ctx.restore();
}

function drawRoute (ctx, screenY, plan, shape, v3) {
    const { from, to, ray, cast } = plan;
    ctx.save();
    ctx.strokeStyle = ray ? '#f6c575' : '#82cfb5';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 6]);
    ctx.beginPath();
    ctx.moveTo(from.x, screenY(from.y));
    ctx.lineTo(ray?.point.x ?? to.x, screenY(ray?.point.y ?? to.y));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(to.x, screenY(to.y), 5, 0, Math.PI * 2);
    ctx.stroke();
    if (v3) {
        const fraction = cast?.fraction ?? 1;
        const x = from.x + (to.x - from.x) * fraction;
        const y = from.y + (to.y - from.y) * fraction;
        drawHull(ctx, screenY, shape, x, y, cast ? '#f6c575' : '#82cfb5', 0.3);
        if (cast) {
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#ffcb81';
            ctx.fillStyle = '#ffcb81';
            ctx.beginPath();
            ctx.arc(cast.point.x, screenY(cast.point.y), 3, 0, Math.PI * 2);
            ctx.fill();
            ctx.beginPath();
            ctx.moveTo(cast.point.x, screenY(cast.point.y));
            ctx.lineTo(cast.point.x + cast.normal.x * 17, screenY(cast.point.y + cast.normal.y * 17));
            ctx.stroke();
        }
    }
    ctx.restore();
}
