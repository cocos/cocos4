const colors = {
    steel: '#486785',
    steelEdge: '#88a8c1',
    panel: '#101d30',
    cargo: '#f0be68',
    runner: '#c68f49',
    belt: '#54ada4',
    gate: '#ef9768',
    goal: '#65cba1',
    label: '#adbed4',
};

const beltLayout = { x: 27, y: 111, width: 460, height: 18 };
const receiver = { x: 525, y: 111, width: 89, height: 97 };
const gateX = 455;
const pivotY = 218;
const guideEnd = 378;
const hitThreshold = 0.7;

export function createCargoCourse (cc, scene, options = {}) {
    const system = cc.PhysicsSystem2D.instance;
    const v3Belt = system.supportsSurfaceMaterial;
    const v3Break = system.supportsJointBreakEvents;
    const v3Hit = system.supportsHitEvents;
    const beltSpeed = options.beltSpeed ?? 2.5;
    const breakForce = options.breakForce ?? 16;
    const rollingResistance = v3Belt ? (options.rollingResistance ?? 0) : 0;
    const beltMode = v3Belt ? 'surface-material' : 'pre-solve';
    const gateMode = v3Break ? 'joint-event' : 'reaction-force';
    const impactMode = v3Hit ? 'hit-event' : 'pre-solve-estimate';
    const useGuide = system.supportsMotionLocks && Boolean(options.guided);
    const fixtures = [];
    const parts = [];
    let launched = false;
    let delivered = false;
    let landed = false;
    let guideUsed = false;
    let lost = false;
    let gateBreaks = 0;
    let gateRelease = 'locked';
    let breakStep = 0;
    let peakLatchForce = 0;
    let contactCount = 0;
    let launchCount = 0;
    let launchStep = 0;
    let stepCount = 0;
    let impactSpeed = 0;
    let impactPoint;
    let impactFrame = 0;

    function bodyAt (name, x, y, dynamic = false) {
        const node = new cc.Node(name);
        node.setPosition(x, y, 0);
        scene.addChild(node);
        const body = node.addComponent(cc.RigidBody2D);
        body.type = dynamic ? cc.ERigidBody2DType.Dynamic : cc.ERigidBody2DType.Static;
        return body;
    }

    function box (node, width, height, color, props = {}) {
        const shape = node.addComponent(cc.BoxCollider2D);
        shape.size.set(width, height);
        Object.assign(shape, props);
        shape.apply();
        fixtures.push({ shape, color });
        return shape;
    }

    const belt = box(
        bodyAt('传送带', beltLayout.x + beltLayout.width / 2, beltLayout.y - beltLayout.height / 2).node,
        beltLayout.width, beltLayout.height, colors.steel, { friction: 0.045 },
    );
    belt.body.enabledContactListener = true;
    if (v3Belt) {
        belt.tangentSpeed = beltSpeed;
        belt.rollingResistance = rollingResistance;
        belt.apply();
    }
    box(bodyAt('接货平台', 551, 102).node, 128, 18, colors.steel, { friction: 0.025 });
    box(bodyAt('缓冲挡板', 617, 142).node, 12, 72, colors.steel, { restitution: 0.03 });
    box(bodyAt('左端护栏', 28, 137).node, 9, 60, colors.steel);

    const cargo = bodyAt('货物车', 78, 198, true);
    cargo.gravityScale = 0;
    cargo.angularDamping = 1.4;
    cargo.enabledContactListener = true;
    const partMaterial = { friction: 0.28, restitution: 0.04 };
    parts.push(box(cargo.node, 43, 16, colors.cargo, partMaterial));
    const loader = new cc.Node('货箱');
    loader.setPosition(-3, 13);
    cargo.node.addChild(loader);
    parts.push(box(loader, 32, 16, colors.cargo, { ...partMaterial, attachedRigidBody: cargo }));
    for (const [name, x] of [['前滑脚', 15], ['后滑脚', -15]]) {
        const node = new cc.Node(name);
        node.setPosition(x, -8);
        cargo.node.addChild(node);
        const shape = node.addComponent(cc.CircleCollider2D);
        shape.radius = 7;
        Object.assign(shape, partMaterial);
        shape.attachedRigidBody = cargo;
        shape.apply();
        fixtures.push({ shape, color: colors.runner, circle: true });
        parts.push(shape);
    }
    if (!v3Belt) {
        belt.on(cc.Contact2DType.PRE_SOLVE, (_self, other, contact) => {
            if (parts.includes(other)) contact.setTangentSpeed(beltSpeed);
        });
    }

    const wall = bodyAt('闸门', gateX, pivotY - 49, true);
    wall.angularDamping = 1.5;
    wall.enabledContactListener = true;
    const door = box(wall.node, 13, 98, colors.gate, { density: 0.65, friction: 0.08 });
    const hingeSupport = bodyAt('闸门铰点', gateX, pivotY);
    const hinge = wall.node.addComponent(cc.HingeJoint2D);
    hinge.connectedBody = hingeSupport;
    hinge.anchor.set(0, 49);
    hinge.enableLimit = true;
    hinge.lowerAngle = -88;
    hinge.upperAngle = 0;
    hinge.motorSpeed = -140;
    hinge.maxMotorTorque = 20;
    hinge.apply();
    const tetherSupport = bodyAt('锁扣固定点', gateX - 56, 144);
    const latch = wall.node.addComponent(cc.DistanceJoint2D);
    latch.connectedBody = tetherSupport;
    latch.anchor.set(0, -25);
    latch.autoCalcDistance = false;
    latch.maxLength = 56;
    if (v3Break) latch.breakForce = breakForce;
    latch.apply();
    if (v3Break) {
        latch.on(cc.Joint2D.EventType.BREAK, breakGate);
    }

    door.on(cc.Contact2DType.BEGIN_CONTACT, (_self, other) => {
        if (parts.includes(other)) contactCount++;
    });
    if (v3Hit) {
        system.configureSolver({ hitEventThreshold: hitThreshold });
        door.enableHitEvents = true;
        door.on(cc.Contact2DType.HIT, (_self, other, hit) => {
            if (!parts.includes(other)) return;
            recordImpact(hit.point, hit.approachSpeed);
        });
    } else {
        const cargoVelocity = new cc.Vec2();
        const gateVelocity = new cc.Vec2();
        door.on(cc.Contact2DType.PRE_SOLVE, (_self, other, contact) => {
            if (!parts.includes(other)) return;
            const { normal, points } = contact.getWorldManifold();
            const sign = contact.colliderA === door ? 1 : -1;
            for (const point of points) {
                cargo.getLinearVelocityFromWorldPoint(point, cargoVelocity);
                wall.getLinearVelocityFromWorldPoint(point, gateVelocity);
                // Point velocities use scene units. Project their relative motion toward the gate.
                const approachSpeed = sign * ((gateVelocity.x - cargoVelocity.x) * normal.x
                    + (gateVelocity.y - cargoVelocity.y) * normal.y) / cc.PHYSICS_2D_PTM_RATIO;
                if (approachSpeed >= hitThreshold) recordImpact(point, approachSpeed);
            }
        });
    }
    belt.on(cc.Contact2DType.BEGIN_CONTACT, (_self, other) => {
        if (!landed && parts.includes(other)) {
            landed = true;
            if (useGuide) {
                cargo.lockPositionY = true;
                guideUsed = true;
            }
        }
    });

    const goalNode = bodyAt('收货感应区', receiver.x + receiver.width / 2, receiver.y + receiver.height / 2);
    goalNode.enabledContactListener = true;
    const goal = goalNode.node.addComponent(cc.BoxCollider2D);
    goal.size.set(receiver.width, receiver.height);
    goal.sensor = true;
    goal.apply();
    goal.on(cc.Contact2DType.BEGIN_CONTACT, (_self, other) => {
        if (launched && parts.includes(other)) delivered = true;
    });

    function launch (power = 3) {
        if (delivered || lost || !Number.isFinite(power)) return;
        launchCount++;
        if (!launched) {
            launched = true;
            launchStep = stepCount;
            cargo.gravityScale = 1;
        }
        const impulseSpeed = Math.max(1, Math.min(5, power)) * 1.35;
        cargo.applyLinearImpulseToCenter(new cc.Vec2(cargo.getMass() * impulseSpeed, 0), true);
    }

    function releaseGate () {
        if (!latch.enabled) return;
        gateRelease = 'manual';
        latch.enabled = false;
        openGate();
    }

    function breakGate () {
        if (gateRelease !== 'locked') return;
        gateRelease = 'overload';
        gateBreaks++;
        breakStep = stepCount - launchStep + Number(v3Break);
        latch.enabled = false;
        openGate();
    }

    function openGate () {
        hinge.enableMotor = true;
        wall.wakeUp();
    }

    function recordImpact (point, speed) {
        // Contact manifolds from the legacy backend are reused between callbacks.
        impactPoint = new cc.Vec2(point);
        impactFrame = stepCount;
        impactSpeed = Math.max(impactSpeed, speed);
    }

    function tick (dt = 1 / 60) {
        stepCount++;
        if (!v3Break && breakForce > 0 && latch.enabled && latch.impl?.impl) {
            const reaction = latch.impl.impl.GetReactionForce(1 / dt);
            const force = Math.hypot(reaction.x, reaction.y);
            reaction.delete?.();
            peakLatchForce = Math.max(peakLatchForce, force);
            if (force >= breakForce) breakGate();
        }
        const position = cargo.node.worldPosition;
        lost ||= !delivered && position.y < 38;
        if (cargo.lockPositionY && position.x >= guideEnd) cargo.lockPositionY = false;
    }

    function update () {
        const position = cargo.node.worldPosition;
        const velocity = cargo.linearVelocity;
        const speed = Math.hypot(velocity.x, velocity.y);
        let status = '货物待发';
        if (delivered) status = '到达收货区';
        else if (lost) status = '货物坠落，重置再试';
        else if (launched && !landed) status = '货物正在下落';
        else if (landed) status = speed < 0.13 ? '货物停住，可以补推' : '货物在运输线上';
        const latchState = gateRelease === 'overload' ? '过载开闸' : gateRelease === 'manual' ? '手动开闸' : '锁扣连接';
        return {
            text: `${status} · ${latchState} · ${speed.toFixed(1)} m/s · 推进 ${launchCount} 次 · 闸门接触 ${contactCount} 次`
                + ` · ${v3Hit ? 'HIT 接近速度' : '接近速度估计'} ${impactSpeed.toFixed(1)} m/s`,
            launched: String(launched),
            delivered: String(delivered),
            lost: String(lost),
            landed: String(landed),
            gateReleased: String(!latch.enabled),
            gateBreaks: String(gateBreaks),
            gateRelease,
            breakStep: String(breakStep),
            peakLatchForce: v3Break || !breakForce ? 'unavailable' : peakLatchForce.toFixed(2),
            beltSpeed: beltSpeed.toFixed(2),
            breakForce: String(breakForce),
            beltMode,
            gateMode,
            impactMode,
            launchCount: String(launchCount),
            cargoX: position.x.toFixed(2),
            cargoY: position.y.toFixed(2),
            cargoMass: cargo.getMass().toFixed(2),
            cargoSpeed: speed.toFixed(2),
            rollingSpeed: Math.abs(cargo.angularVelocity).toFixed(2),
            impactSpeed: impactSpeed.toFixed(2),
            contactCount: String(contactCount),
            guideLocked: String(cargo.lockPositionY),
            guideUsed: String(guideUsed),
        };
    }

    function draw (ctx, view) {
        const y = (worldY) => view.height - worldY;
        ctx.save();
        ctx.fillStyle = colors.panel;
        ctx.fillRect(22, y(111), 600, 67);
        ctx.strokeStyle = '#283b51';
        ctx.lineWidth = 3;
        for (const x of [44, 153, 262, 371, 480, 587]) {
            ctx.beginPath();
            ctx.moveTo(x, y(99));
            ctx.lineTo(x + 24, y(45));
            ctx.stroke();
        }

        ctx.fillStyle = delivered ? '#24564f' : '#1c3e42';
        ctx.fillRect(receiver.x, y(receiver.y + receiver.height), receiver.width, receiver.height);
        ctx.strokeStyle = colors.goal;
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 5]);
        ctx.strokeRect(receiver.x, y(receiver.y + receiver.height), receiver.width, receiver.height);
        ctx.setLineDash([]);

        if (useGuide) {
            ctx.strokeStyle = cargo.lockPositionY ? '#88eddb' : '#526b80';
            ctx.lineWidth = 2;
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            ctx.moveTo(96, y(126));
            ctx.lineTo(guideEnd, y(126));
            ctx.stroke();
            ctx.setLineDash([]);
        }

        for (const { shape, color, circle } of fixtures) {
            ctx.fillStyle = color;
            ctx.strokeStyle = color === colors.steel ? colors.steelEdge : '#172639';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            if (circle) {
                const center = shape.worldPosition;
                ctx.arc(center.x, y(center.y), shape.worldRadius, 0, Math.PI * 2);
            } else {
                const [first, ...others] = shape.worldPoints;
                ctx.moveTo(first.x, y(first.y));
                for (const point of others) ctx.lineTo(point.x, y(point.y));
                ctx.closePath();
            }
            ctx.fill();
            ctx.stroke();
        }

        drawBelt(ctx, view, beltSpeed, stepCount);
        ctx.fillStyle = colors.steelEdge;
        ctx.fillRect(gateX - 6, y(pivotY + 9), 12, 8);
        ctx.beginPath();
        ctx.arc(gateX, y(pivotY), 5, 0, Math.PI * 2);
        ctx.fill();
        if (latch.enabled) {
            const point = wall.getWorldPoint(new cc.Vec2(0, -25), new cc.Vec2());
            ctx.strokeStyle = colors.gate;
            ctx.lineWidth = 2;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(gateX - 56, y(144));
            ctx.lineTo(point.x, y(point.y));
            ctx.stroke();
            ctx.setLineDash([]);
        }
        if (impactPoint && stepCount - impactFrame < 42) {
            ctx.strokeStyle = colors.gate;
            ctx.lineWidth = 2;
            const radius = 6 + (stepCount - impactFrame) * 0.45;
            ctx.beginPath();
            ctx.arc(impactPoint.x, y(impactPoint.y), radius, 0, Math.PI * 2);
            ctx.stroke();
        }

        ctx.textAlign = 'center';
        ctx.font = '600 13px system-ui';
        for (const [x, worldY, title, color] of [
            [90, 254, `复合货件 ${cargo.getMass().toFixed(2)} kg`, colors.label],
            [253, 76, `传送带 ${beltSpeed.toFixed(1)} m/s · ${v3Belt ? '表面材质' : '接触回调'}`, colors.belt],
            [451, 257, gateBreaks ? '锁扣已断裂' : breakForce ? `锁扣 ${breakForce} N` : '锁扣 · 禁用过载', colors.gate],
            [570, 234, delivered ? '已收货' : '收货感应区', colors.goal],
        ]) {
            ctx.fillStyle = color;
            ctx.fillText(title, x, y(worldY));
        }
        ctx.restore();
    }

    return { launch, releaseGate, tick, update, draw };
}

function drawBelt (ctx, view, speed, stepCount) {
    if (!speed) return;
    const { x, y, width, height } = beltLayout;
    const top = view.height - y;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x + 1, top + 1, width - 2, height - 2);
    ctx.clip();
    ctx.strokeStyle = colors.belt;
    ctx.lineWidth = 2;
    const stride = 27;
    const phase = ((stepCount * speed * 32 / 60) % stride + stride) % stride;
    for (let at = x + phase - stride; at < x + width + stride; at += stride) {
        const dir = Math.sign(speed);
        ctx.beginPath();
        ctx.moveTo(at - 4 * dir, top + 4);
        ctx.lineTo(at + 4 * dir, top + 9);
        ctx.lineTo(at - 4 * dir, top + 14);
        ctx.stroke();
    }
    ctx.restore();
}
