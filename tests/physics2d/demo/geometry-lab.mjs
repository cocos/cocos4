const aColor = '#78d4f4';
const bColor = '#f2be76';
const sharedColor = '#b5efb9';
const presets = {
    cross: [{ x: 320, y: 180, width: 220, height: 84 }, { x: 320, y: 180, width: 84, height: 220 }],
    contained: [{ x: 320, y: 180, width: 250, height: 160 }, { x: 320, y: 180, radius: 45 }],
    edge: [{ x: 270, y: 180, width: 100, height: 120 }, { x: 370, y: 180, width: 100, height: 80 }],
    tangent: [{ x: 240, y: 180, radius: 50 }, { x: 335, y: 180, width: 90, height: 120 }],
    coincident: [{ x: 320, y: 180, radius: 65 }, { x: 320, y: 180, radius: 65 }],
    polygon: [
        { x: 275, y: 180, points: [[-90, -70], [90, -70], [90, -15], [20, -15], [20, 70], [-90, 70]] },
        { x: 308, y: 184, radius: 55 },
    ],
};

function format (value) {
    return String(Number(value.toFixed(2)));
}

function vectorText ({ x, y }) {
    return `(${format(x)}, ${format(y)})`;
}

function makeCollider (cc, scene, name, spec) {
    const node = new cc.Node(name);
    node.setPosition(spec.x, spec.y, 0);
    scene.addChild(node);
    let collider;
    if (spec.radius !== undefined) {
        collider = node.addComponent(cc.CircleCollider2D);
        collider.radius = spec.radius;
    } else if (spec.points) {
        collider = node.addComponent(cc.PolygonCollider2D);
        collider.points = spec.points.map(([x, y]) => new cc.Vec2(x, y));
    } else {
        collider = node.addComponent(cc.BoxCollider2D);
        collider.size.set(spec.width, spec.height);
    }
    collider.apply();
    return collider;
}

function drawOutline (ctx, height, shape, color) {
    ctx.beginPath();
    const points = shape.worldPoints;
    if (points) {
        if (points.length === 0) return;
        ctx.moveTo(points[0].x, height - points[0].y);
        for (const point of points.slice(1)) ctx.lineTo(point.x, height - point.y);
        ctx.closePath();
    } else {
        const center = shape.worldPosition;
        ctx.arc(center.x, height - center.y, shape.worldRadius, 0, Math.PI * 2);
    }
    ctx.save();
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.15;
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
}

function drawArrow (ctx, height, from, direction, length, color) {
    const x = from.x + length * direction.x;
    const y = height - from.y - length * direction.y;
    const tip = 5;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(from.x, height - from.y);
    ctx.lineTo(x, y);
    ctx.lineTo(x - tip * direction.x + tip * direction.y, y + tip * direction.y + tip * direction.x);
    ctx.moveTo(x, y);
    ctx.lineTo(x - tip * direction.x - tip * direction.y, y + tip * direction.y - tip * direction.x);
    ctx.stroke();
}

export function createIntersectionLab (cc, scene, preset) {
    const physics = cc.PhysicsSystem2D.instance;
    const [specA, specB] = presets[preset];
    const a = makeCollider(cc, scene, '轮廓 A', specA);
    const b = makeCollider(cc, scene, '轮廓 B', specB);
    let result;

    function moveB (x, y) {
        b.node.setPosition(x, y, 0);
    }

    function snapshot () {
        result = physics.intersectColliders(a, b);
        const { points, segments, overlaps, coincidentBoundary } = result;
        const text = `${overlaps ? '轮廓重叠或相接' : '分离'} · ${points.length} 个边界交点 · ${segments.length} 段共边`
            + (coincidentBoundary ? ' · 两个圆的整条圆周重合' : '');
        const rows = points.map(({ point, tangentsA, tangentsB }, i) => (
            `${i + 1}. ${vectorText(point)}    A ${tangentsA.map(vectorText).join(' / ')}    B ${tangentsB.map(vectorText).join(' / ')}`
        ));
        for (const { start, end, tangentA, tangentB } of segments) {
            rows.push(`共边 ${vectorText(start)} → ${vectorText(end)}    A ${vectorText(tangentA)}    B ${vectorText(tangentB)}`);
        }
        if (!rows.length && overlaps && !coincidentBoundary) rows.push('这组形状有重叠，边界没有交点。');
        return {
            text,
            readout: rows.join('\n'),
            overlaps,
            pointCount: points.length,
            segmentCount: segments.length,
            coincidentBoundary,
            tangentCountA: points.reduce((count, item) => count + item.tangentsA.length, 0),
            tangentCountB: points.reduce((count, item) => count + item.tangentsB.length, 0),
            pointCoordinates: JSON.stringify(points.map(({ point }) => [point.x, point.y])),
            pointTangents: JSON.stringify(points.map(({ tangentsA, tangentsB }) => ({
                a: tangentsA.map(({ x, y }) => [x, y]),
                b: tangentsB.map(({ x, y }) => [x, y]),
            }))),
        };
    }

    function draw (ctx, view) {
        const height = view.height;
        drawOutline(ctx, height, a, aColor);
        drawOutline(ctx, height, b, bColor);
        ctx.fillStyle = '#c9dcee';
        ctx.font = '12px system-ui';
        ctx.fillText('A', a.node.worldPosition.x - 16, height - a.node.worldPosition.y + 3);
        ctx.fillText('B', b.node.worldPosition.x + 9, height - b.node.worldPosition.y + 3);
        for (const { start, end, tangentA, tangentB } of result.segments) {
            ctx.strokeStyle = sharedColor;
            ctx.lineWidth = 5;
            ctx.beginPath();
            ctx.moveTo(start.x, height - start.y);
            ctx.lineTo(end.x, height - end.y);
            ctx.stroke();
            drawArrow(ctx, height, { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 }, tangentA, 25, aColor);
            drawArrow(ctx, height, { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 }, tangentB, 25, bColor);
        }
        for (const [i, { point, tangentsA, tangentsB }] of result.points.entries()) {
            for (const tangent of tangentsA) drawArrow(ctx, height, point, tangent, 27, aColor);
            for (const tangent of tangentsB) drawArrow(ctx, height, point, tangent, 27, bColor);
            ctx.fillStyle = '#eef8fc';
            ctx.beginPath();
            ctx.arc(point.x, height - point.y, 4, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillText(String(i + 1), point.x + 7, height - point.y - 7);
        }
    }

    return { moveB, snapshot, draw };
}

export function createBoxAngleLab (cc, scene, angles) {
    const physics = cc.PhysicsSystem2D.instance;
    const node = new cc.Node('同节点双盒');
    node.setPosition(320, 174, 0);
    scene.addChild(node);
    const body = node.addComponent(cc.RigidBody2D);
    body.type = cc.ERigidBody2DType.Static;
    const a = node.addComponent(cc.BoxCollider2D);
    const b = node.addComponent(cc.BoxCollider2D);
    a.offset.set(-108, 0);
    b.offset.set(108, 0);
    for (const box of [a, b]) box.size.set(145, 44);
    setAngles(angles);
    let scans = [];

    function setAngles ({ angleA, angleB, nodeAngle }) {
        node.angle = nodeAngle;
        a.angle = angleA;
        b.angle = angleB;
        a.apply();
        b.apply();
    }

    function scan (box) {
        const vertices = box.worldPoints;
        const x = vertices.reduce((sum, point) => sum + point.x, 0) / vertices.length + 18;
        const centerY = vertices.reduce((sum, point) => sum + point.y, 0) / vertices.length;
        const from = new cc.Vec2(x, centerY + 95);
        const to = new cc.Vec2(x, centerY - 95);
        const hit = physics.raycast(from, to, cc.ERaycast2DType.All).find((candidate) => candidate.collider === box);
        const edgeX = vertices[3].x - vertices[0].x;
        const edgeY = vertices[3].y - vertices[0].y;
        return { hit, from, to, worldAngle: Math.atan2(edgeY, edgeX) * 180 / Math.PI };
    }

    function snapshot () {
        scans = [scan(a), scan(b)];
        const sameNode = a.node === b.node;
        const sameBody = a.body === body && b.body === body;
        const [left, right] = scans;
        const readout = [a, b].map((box, index) => {
            const { hit, worldAngle } = scans[index];
            const surface = hit ? `射线命中 ${vectorText(hit.point)} · 法线 ${vectorText(hit.normal)}` : '该射线未命中';
            return `${index === 0 ? 'A' : 'B'}  局部 ${format(box.angle)}° · 世界 ${format(worldAngle)}° · ${surface}`;
        }).join('\n');
        return {
            text: 'A、B 共用一个节点和一个刚体。图中两条射线显示实际夹具命中位置和表面法线。',
            readout,
            sameNode,
            sameBody,
            angleA: a.angle,
            angleB: b.angle,
            worldAngleA: format(left.worldAngle),
            worldAngleB: format(right.worldAngle),
            hitAY: left.hit ? format(left.hit.point.y) : '',
            hitBY: right.hit ? format(right.hit.point.y) : '',
            normalAX: left.hit ? format(left.hit.normal.x) : '',
            normalBX: right.hit ? format(right.hit.normal.x) : '',
        };
    }

    function draw (ctx, view) {
        const height = view.height;
        drawOutline(ctx, height, a, aColor);
        drawOutline(ctx, height, b, bColor);
        ctx.fillStyle = '#c9dcee';
        ctx.font = '12px system-ui';
        ctx.fillText('共用节点原点', 286, height - 157);
        ctx.beginPath();
        ctx.arc(node.worldPosition.x, height - node.worldPosition.y, 4, 0, Math.PI * 2);
        ctx.fill();
        for (const [{ hit, from, to }, color, name] of [[scans[0], aColor, 'A'], [scans[1], bColor, 'B']]) {
            ctx.save();
            ctx.setLineDash([5, 5]);
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(from.x, height - from.y);
            ctx.lineTo(from.x, height - (hit?.point.y ?? to.y));
            ctx.stroke();
            ctx.restore();
            ctx.fillStyle = color;
            ctx.fillText(name, from.x + 8, height - from.y + 4);
            if (hit) drawArrow(ctx, height, hit.point, hit.normal, 30, color);
        }
    }

    return { setAngles, snapshot, draw };
}
