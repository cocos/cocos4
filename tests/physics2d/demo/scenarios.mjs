const surfaceColor = '#526e89';
const controlColor = '#88b6d2';
const sampleColor = '#f6c575';

export function createScenario (cc, scene, experiment, options) {
    const physics = cc.PhysicsSystem2D.instance;
    const model = { objects: [], anchors: [], labels: [], steps: 180, update: () => ({}) };

    function addBody (x, y, dynamic = false) {
        const node = new cc.Node();
        node.setPosition(x, y, 0);
        scene.addChild(node);
        const body = node.addComponent(cc.RigidBody2D);
        body.type = dynamic ? cc.ERigidBody2DType.Dynamic : cc.ERigidBody2DType.Static;
        return body;
    }

    function addBox (body, width, height, color = surfaceColor, material = {}) {
        const collider = body.node.addComponent(cc.BoxCollider2D);
        collider.size.set(width, height);
        Object.assign(collider, material);
        collider.apply();
        model.objects.push({ body, color, width, height });
        return collider;
    }

    function addCircle (body, radius, color, material) {
        const collider = body.node.addComponent(cc.CircleCollider2D);
        collider.radius = radius;
        Object.assign(collider, material);
        collider.apply();
        model.objects.push({ body, color, radius });
        return collider;
    }

    if (experiment === 'materials') {
        if (physics.supportsSolverOption('restitutionThreshold')) {
            physics.configureSolver({ restitutionThreshold: options.threshold, solverSubStepCount: options.substeps });
        }
        model.steps = 150;
        const platform = addBox(addBody(320, 166), 596, 12, surfaceColor, { friction: 0.6, restitution: 0 });
        addBox(addBody(320, 40), 596, 12, surfaceColor, { friction: 1, restitution: 0 });
        const samples = [0, 1].map((index) => {
            const x = index ? 412 : 106;
            const color = index ? sampleColor : controlColor;
            const ball = addBody(x + 54, 296, true);
            ball.enabledContactListener = true;
            const circle = addCircle(ball, 15, color, { restitution: index ? options.restitution : 0 });
            const slide = addBody(x, 58, true);
            slide.fixedRotation = true;
            addBox(slide, 24, 24, color, { friction: index ? options.friction : 0.05 });
            slide.linearVelocity = new cc.Vec2(2.4, 0);
            const values = { x, ball, slide, hit: false, rebound: 0, distance: 0 };
            circle.on(cc.Contact2DType.BEGIN_CONTACT, (_self, other) => {
                if (other === platform) values.hit = true;
            });
            model.labels.push({ x: x + 54, y: 332, text: index ? `弹性 ${options.restitution}` : '弹性 0' });
            model.labels.push({ x, y: 106, text: index ? `摩擦 ${options.friction}` : '摩擦 0.05' });
            return values;
        });
        model.update = () => {
            for (const sample of samples) {
                if (sample.hit) sample.rebound = Math.max(sample.rebound, sample.ball.node.worldPosition.y - 187);
                sample.distance = sample.slide.node.worldPosition.x - sample.x;
            }
            const [a, b] = samples;
            return {
                text: `反弹高度 ${a.rebound.toFixed(1)} / ${b.rebound.toFixed(1)} · 滑行距离 ${a.distance.toFixed(1)} / ${b.distance.toFixed(1)}（左 / 右）`,
                rebound: b.rebound.toFixed(2),
                slideDifference: (a.distance - b.distance).toFixed(2),
            };
        };
    } else if (experiment === 'joints') {
        const { frequency, direction } = options;
        physics.collisionMatrix[4] = 0;
        const definitions = [
            ['距离', cc.DistanceJoint2D, { autoCalcDistance: false, maxLength: 54 }, 24],
            ['弹簧', cc.SpringJoint2D, { autoCalcDistance: false, distance: 36, frequency, dampingRatio: 0.7 }, 65],
            ['固定', cc.FixedJoint2D, { frequency: 0 }, 0],
            ['铰链', cc.HingeJoint2D, { enableMotor: true, motorSpeed: 90 * direction, maxMotorTorque: 10, enableLimit: true, lowerAngle: -45, upperAngle: 45 }, 0],
            ['滑动', cc.SliderJoint2D, { autoCalcAngle: false, angle: 0, enableMotor: true, motorSpeed: direction, maxMotorForce: 100, enableLimit: true, lowerLimit: -38, upperLimit: 38 }, 0],
            ['车轮', cc.WheelJoint2D, { angle: 90, frequency, dampingRatio: 0.75, enableMotor: true, motorSpeed: 90 * direction, maxMotorTorque: 10 }, 0],
        ];
        const rigs = definitions.map(([title, Joint, config, offset], i) => {
            const x = 106 + (i % 3) * 214;
            const y = i < 3 ? 272 : 118;
            const anchor = addBody(x, y);
            const body = addBody(x, y - offset, true);
            if (i !== 0) body.gravityScale = 0;
            addBox(body, 36, 16, i < 3 ? controlColor : sampleColor, { group: 4 });
            const joint = body.node.addComponent(Joint);
            Object.assign(joint, { connectedBody: anchor }, config);
            joint.apply();
            model.labels.push({ x, y: y + 34, text: title });
            model.anchors.push({ anchor, body });
            if (i === 2) body.applyAngularImpulse(0.5, true);
            if (i === 5) body.applyLinearImpulseToCenter(new cc.Vec2(0, -0.5), true);
            return { body, x, y };
        });
        model.steps = 132;
        model.update = () => ({
            text: `距离 ${Math.abs(rigs[0].y - rigs[0].body.node.worldPosition.y).toFixed(1)} · 铰链 ${rigs[3].body.node.getAngle2D().toFixed(1)}° · 滑动 ${(rigs[4].body.node.worldPosition.x - rigs[4].x).toFixed(1)}`,
            hingeAngle: rigs[3].body.node.getAngle2D().toFixed(2),
            slideX: (rigs[4].body.node.worldPosition.x - rigs[4].x).toFixed(2),
        });
    } else if (experiment === 'compound') {
        const a = addBody(150, 128, true);
        const b = addBody(400, 128, true);
        for (const body of [a, b]) {
            body.gravityScale = 0;
            body.fixedRotation = true;
            addBox(body, 36, 20, surfaceColor);
        }
        const wing = new cc.Node('翼板');
        wing.setPosition(0, 29);
        a.node.addChild(wing);
        const wingShape = wing.addComponent(cc.BoxCollider2D);
        wingShape.size.set(100, 14);
        wingShape.attachedRigidBody = a;
        model.objects.push({ collider: wingShape, color: controlColor });
        const wheel = new cc.Node('圆形部件');
        wheel.setPosition(212, 153);
        scene.addChild(wheel);
        const wheelShape = wheel.addComponent(cc.CircleCollider2D);
        wheelShape.radius = 18;
        wheelShape.attachedRigidBody = a;
        model.objects.push({ collider: wheelShape, color: sampleColor });
        model.boundCircle = wheelShape;
        if (physics.supportsMotionLocks) {
            a.lockPositionX = options.axisLock === 'x';
            a.lockPositionY = options.axisLock === 'y';
        }
        a.linearVelocity = new cc.Vec2(2.2, 1.5);
        b.linearVelocity = new cc.Vec2(0.8, 0);
        model.labels.push({ x: 150, y: 58, text: '刚体 A · 翼板绑定在子节点' });
        model.labels.push({ x: 402, y: 58, text: '刚体 B · 可接收独立圆形' });
        model.steps = 126;
        model.advance = (frame) => {
            if (frame !== 40 || !options.transferShape) return;
            const center = wheelShape.worldPosition;
            wheel.setWorldPosition(center.x, center.y, 0);
            wheelShape.attachedRigidBody = b;
        };
        model.update = () => {
            const owner = wheelShape.body === a ? 'A' : 'B';
            const dx = a.node.worldPosition.x - 150;
            const dy = a.node.worldPosition.y - 128;
            const massA = a.getMass();
            const massB = b.getMass();
            return {
                text: `圆形部件归属 ${owner} · A 位移 (${dx.toFixed(1)}, ${dy.toFixed(1)}) · A/B 质量 ${massA.toFixed(2)} / ${massB.toFixed(2)} kg`,
                owner,
                dx: dx.toFixed(2),
                dy: dy.toFixed(2),
                massA: massA.toFixed(2),
                massB: massB.toFixed(2),
            };
        };
    } else if (experiment === 'surface') {
        physics.configureSolver({ hitEventThreshold: options.hitThreshold });
        addBox(addBody(320, 95), 566, 18, surfaceColor, {
            friction: 0.3,
            tangentSpeed: options.beltSpeed,
            frictionCombine: cc.EPhysicsMaterialCombine2D[options.frictionMix],
        });
        const body = addBody(320, 238, true);
        body.fixedRotation = true;
        const box = addBox(body, 30, 30, sampleColor, { friction: 1, enableHitEvents: true });
        let hits = 0;
        let hitSpeed = 0;
        box.on(cc.Contact2DType.HIT, (_self, _other, hit) => {
            hits++;
            hitSpeed = Math.max(hitSpeed, hit.approachSpeed);
        });
        model.labels.push({ x: 320, y: 64, text: `传送带 ${options.beltSpeed} m/s` });
        model.steps = 145;
        model.update = () => {
            const beltTravel = body.node.worldPosition.x - 320;
            return {
                text: `水平位移 ${beltTravel.toFixed(1)} · 撞击 ${hits} 次 · 最大接近速度 ${hitSpeed.toFixed(2)} m/s`,
                beltTravel: beltTravel.toFixed(2),
                hits: String(hits),
                hitSpeed: hitSpeed.toFixed(2),
            };
        };
    } else if (experiment === 'break') {
        addBox(addBody(320, 38), 540, 16);
        const suspended = [180, 460].map((x, i) => {
            const anchor = addBody(x, 268);
            const body = addBody(x, 210, true);
            addBox(body, 36, 36, i === 0 ? sampleColor : controlColor);
            const joint = body.node.addComponent(cc.DistanceJoint2D);
            joint.connectedBody = anchor;
            joint.autoCalcDistance = false;
            joint.maxLength = 58;
            joint.breakForce = i === 0 ? options.breakForce : 80;
            joint.apply();
            const load = { body, joint, breaks: 0 };
            joint.on(cc.Joint2D.EventType.BREAK, () => { load.breaks++; });
            model.labels.push({ x, y: 306, text: joint.breakForce ? `断裂阈值 ${joint.breakForce} N` : '断裂阈值关闭' });
            model.anchors.push({ anchor, body, joint });
            return load;
        });
        model.steps = 126;
        model.update = () => {
            const [weak, strong] = suspended;
            return {
                text: `断裂事件 ${weak.breaks} / ${strong.breaks} · 负载高度 ${weak.body.node.worldPosition.y.toFixed(1)} / ${strong.body.node.worldPosition.y.toFixed(1)}（左 / 右）`,
                breakEvents: String(weak.breaks),
                controlBreaks: String(strong.breaks),
                weakEnabled: String(weak.joint.enabled),
                strongEnabled: String(strong.joint.enabled),
                weakY: weak.body.node.worldPosition.y.toFixed(2),
            };
        };
    } else {
        const blocked = options.blocked;
        const detector = options.sensor;
        physics.collisionMatrix[2] = blocked ? 1 : 0;
        const region = addBox(addBody(164, 170), 62, 86, '#459589', { sensor: detector });
        const gate = addBox(addBody(338, 170), 16, 110, '#c77951', { group: 2 });
        const body = addBody(62, 170, true);
        body.gravityScale = 0;
        body.enabledContactListener = true;
        const moving = addCircle(body, 13, sampleColor, {});
        const contacts = { enter: 0, exit: 0, gate: 0 };
        moving.on(cc.Contact2DType.BEGIN_CONTACT, (_self, other) => {
            if (other === region) contacts.enter++;
            if (other === gate) contacts.gate++;
        });
        moving.on(cc.Contact2DType.END_CONTACT, (_self, other) => {
            if (other === region) contacts.exit++;
        });
        body.linearVelocity = new cc.Vec2(4, 0);
        model.labels.push({ x: 164, y: 237, text: detector ? 'Sensor' : '实体检测区' });
        model.labels.push({ x: 338, y: 245, text: blocked ? '闸门分组启用' : '闸门分组屏蔽' });
        model.steps = 216;
        model.update = () => ({
            text: `进入 ${contacts.enter} · 离开 ${contacts.exit} · 闸门碰撞 ${contacts.gate} · 刚体 x=${body.node.worldPosition.x.toFixed(1)}`,
            sensorEnter: String(contacts.enter),
            sensorExit: String(contacts.exit),
            gateHits: String(contacts.gate),
            filteredX: body.node.worldPosition.x.toFixed(2),
        });
    }
    return model;
}

export function drawScenario (ctx, view, model) {
    const owner = model.boundCircle?.body;
    if (owner) {
        const from = owner.node.worldPosition;
        const to = model.boundCircle.worldPosition;
        ctx.save();
        ctx.strokeStyle = sampleColor;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 5]);
        ctx.beginPath();
        ctx.moveTo(from.x, view.height - from.y);
        ctx.lineTo(to.x, view.height - to.y);
        ctx.stroke();
        ctx.restore();
    }
    for (const entry of model.anchors) {
        const a = entry.anchor.node.worldPosition;
        const b = entry.body.node.worldPosition;
        if (entry.joint?.enabled !== false) {
            ctx.strokeStyle = '#7296b4';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(a.x, view.height - a.y);
            ctx.lineTo(b.x, view.height - b.y);
            ctx.stroke();
        }
        ctx.fillStyle = '#c9dcee';
        ctx.fillRect(a.x - 3, view.height - a.y - 3, 6, 6);
    }
    for (const { body, color, width, height, radius, collider } of model.objects) {
        if (collider) {
            ctx.fillStyle = color;
            ctx.beginPath();
            if (collider.worldPoints) {
                const [first, ...rest] = collider.worldPoints;
                ctx.moveTo(first.x, view.height - first.y);
                for (const point of rest) ctx.lineTo(point.x, view.height - point.y);
                ctx.closePath();
            } else {
                const center = collider.worldPosition;
                ctx.arc(center.x, view.height - center.y, collider.worldRadius, 0, Math.PI * 2);
            }
            ctx.fill();
            continue;
        }
        const { x, y } = body.node.worldPosition;
        ctx.save();
        ctx.translate(x, view.height - y);
        ctx.rotate(-body.node.getAngle2D() * Math.PI / 180);
        ctx.fillStyle = color;
        if (radius) {
            ctx.beginPath();
            ctx.arc(0, 0, radius, 0, Math.PI * 2);
            ctx.fill();
        } else {
            ctx.fillRect(-width / 2, -height / 2, width, height);
        }
        ctx.restore();
    }
    ctx.fillStyle = '#bdcfe1';
    ctx.textAlign = 'center';
    ctx.font = '14px system-ui';
    for (const { x, y, text } of model.labels) ctx.fillText(text, x, view.height - y);
}
