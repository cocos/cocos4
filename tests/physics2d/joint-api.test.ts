import { Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Node, NodeEventType, Scene } from '../../cocos/scene-graph';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-wasm';
import {
    BoxCollider2D, Contact2DType, DistanceJoint2D, EJoint2DType, ERigidBody2DType, FixedJoint2D,
    HingeJoint2D, Joint2D, MouseJoint2D, PhysicsSystem2D, RelativeJoint2D, RigidBody2D, selector,
    SliderJoint2D, SpringJoint2D, WheelJoint2D,
} from '../../exports/physics-2d-framework';

const dt = 1 / 60;
let scene: Scene;

function addBody (x: number, y: number, type = ERigidBody2DType.Dynamic): RigidBody2D {
    const node = new Node();
    node.setPosition(x, y, 0);
    scene.addChild(node);
    const body = node.addComponent(RigidBody2D);
    body.type = type;
    body.gravityScale = 0;
    if (type !== ERigidBody2DType.Static) {
        const collider = node.addComponent(BoxCollider2D);
        collider.size.set(32, 32);
        collider.apply();
    }
    return body;
}

function useBackend (backend: string): void {
    scene = new Scene(backend);
    director.runSceneImmediate(scene);
    selector.switchTo(backend);
    expect(selector.id).toBe(backend);
    const system = PhysicsSystem2D.instance;
    system.enable = true;
    system.autoSimulation = true;
    system.gravity = new Vec2(0, -320);
    system.allowSleep = true;
    system.maxSubSteps = 1;
    system.fixedTimeStep = dt;
    system.resetAccumulator();
}

function advance (frames: number): void {
    for (let frame = 0; frame < frames; frame++) director.tick(dt);
}

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await Promise.all([waitForBox2dWasmInstantiation(), waitForBox2D3()]);
    PhysicsSystem2D.constructAndRegister();
});

describe.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s joint API', (backend) => {
    beforeEach(() => useBackend(backend));

    test('resolves joint bodies and anchors, supports ground attachment and rebuilds on apply', () => {
        const anchor = addBody(32, 80, ERigidBody2DType.Static);
        const body = addBody(0, 80);
        const joint = body.node.addComponent(HingeJoint2D);
        expect(joint).toBeInstanceOf(Joint2D);
        expect(joint.body).toBe(body);
        expect(joint.TYPE).toBe(EJoint2DType.HINGE);
        joint.anchor.set(16, 0);
        joint.connectedAnchor.set(-16, 0);
        joint.connectedBody = anchor;
        joint.apply();
        expect(joint.impl?.impl).toBeTruthy();

        body.angularVelocity = 2;
        advance(18);
        expect(Math.abs(body.node.getAngle2D())).toBeGreaterThan(10);
        const pivot = body.getWorldPoint(joint.anchor, new Vec2());
        expect(pivot.x).toBeCloseTo(16, 0);
        expect(pivot.y).toBeCloseTo(80, 0);

        joint.enabled = false;
        expect(joint.impl?.impl).toBeFalsy();
        joint.connectedBody = null;
        joint.connectedAnchor.set(pivot);
        joint.enabled = true;
        joint.apply();
        expect(joint.impl?.impl).toBeTruthy();
        advance(20);
        const newPivot = body.getWorldPoint(joint.anchor, new Vec2());
        expect(newPivot.x).toBeCloseTo(pivot.x, 0);
        expect(newPivot.y).toBeCloseTo(pivot.y, 0);
    });

    test('collideConnected controls contacts when linked shapes encounter each other', () => {
        const a = addBody(0, 80);
        const b = addBody(0, 80);
        a.enabledContactListener = true;
        const onBegin = jest.fn();
        a.node.getComponent(BoxCollider2D)!.on(Contact2DType.BEGIN_CONTACT, onBegin);
        const joint = a.node.addComponent(FixedJoint2D);
        joint.connectedBody = b;
        joint.frequency = 0;
        joint.dampingRatio = 0.6;
        joint.collideConnected = false;
        joint.apply();
        expect(joint.frequency).toBe(0);
        expect(joint.dampingRatio).toBe(0.6);
        advance(5);
        expect(onBegin).not.toHaveBeenCalled();
        joint.enabled = false;
        b.node.setPosition(80, 80, 0);
        advance(3);
        joint.collideConnected = true;
        joint.enabled = true;
        joint.apply();
        b.node.setPosition(0, 80, 0);
        advance(5);
        expect(onBegin).toHaveBeenCalledTimes(1);
    });

    test('preserves backend contact behavior when reapplying a joint to stationary overlapping bodies', () => {
        const a = addBody(0, 80);
        const b = addBody(0, 80);
        a.enabledContactListener = true;
        const onBegin = jest.fn();
        const onEnd = jest.fn();
        const collider = a.node.getComponent(BoxCollider2D)!;
        collider.on(Contact2DType.BEGIN_CONTACT, onBegin);
        collider.on(Contact2DType.END_CONTACT, onEnd);
        const joint = a.node.addComponent(FixedJoint2D);
        joint.connectedBody = b;
        joint.collideConnected = false;
        joint.apply();
        advance(5);
        expect(onBegin).not.toHaveBeenCalled();
        expect(a.node.worldPosition.x).toBe(0);
        expect(b.node.worldPosition.x).toBe(0);

        joint.collideConnected = true;
        joint.apply();
        advance(5);
        // The legacy WASM broad phase waits for a new overlap instead of forcing a refilter.
        const expected = backend === 'box2d-wasm' ? 0 : 1;
        expect(onBegin).toHaveBeenCalledTimes(expected);
        expect(onEnd).not.toHaveBeenCalled();
        joint.apply();
        advance(3);
        expect(onBegin).toHaveBeenCalledTimes(expected);
        expect(onEnd).not.toHaveBeenCalled();
    });

    test('only Box2D v3 reports sensor overlaps through a joint with collideConnected disabled', () => {
        const a = addBody(0, 80);
        const b = addBody(0, 80);
        const sensor = b.node.getComponent(BoxCollider2D)!;
        sensor.sensor = true;
        sensor.apply();

        a.enabledContactListener = true;
        const onBegin = jest.fn();
        const solid = a.node.getComponent(BoxCollider2D)!;
        solid.on(Contact2DType.BEGIN_CONTACT, onBegin);
        const joint = a.node.addComponent(FixedJoint2D);
        joint.connectedBody = b;
        joint.apply();
        expect(joint.collideConnected).toBe(false);

        advance(5);
        expect(onBegin).toHaveBeenCalledTimes(backend === 'box2d-v3' ? 1 : 0);
        if (backend === 'box2d-v3') expect(onBegin.mock.calls[0].slice(0, 2)).toEqual([solid, sensor]);
    });

    test('distance and spring can calculate lengths or apply new physical limits and rest lengths', () => {
        const anchor = addBody(0, 80, ERigidBody2DType.Static);
        const body = addBody(0, 32);
        const distance = body.node.addComponent(DistanceJoint2D);
        expect(distance.autoCalcDistance).toBe(true);
        expect(distance.maxLength).toBeCloseTo(32);
        distance.connectedBody = anchor;
        expect(distance.maxLength).toBeCloseTo(48);
        distance.autoCalcDistance = false;
        distance.maxLength = 32;
        distance.apply();
        advance(40);
        expect(body.node.worldPosition.y).toBeGreaterThanOrEqual(47.8);
        distance.enabled = false;

        body.node.setPosition(0, 32, 0);
        body.linearVelocity = new Vec2();
        const spring = body.node.addComponent(SpringJoint2D);
        expect(spring.autoCalcDistance).toBe(true);
        expect(spring.distance).toBeCloseTo(32);
        spring.connectedBody = anchor;
        expect(spring.distance).toBeCloseTo(48);
        spring.autoCalcDistance = false;
        spring.distance = 20;
        spring.frequency = 5;
        spring.dampingRatio = 0.85;
        spring.apply();
        expect(spring.frequency).toBe(5);
        expect(spring.dampingRatio).toBe(0.85);
        advance(100);
        expect(body.node.worldPosition.y).toBeCloseTo(60, 0);
        spring.distance = 36;
        // Recreate the legacy distance joint using its authored scene-space length.
        if (backend !== 'box2d-v3') spring.apply();
        body.wakeUp();
        advance(100);
        expect(body.node.worldPosition.y).toBeCloseTo(44, 0);
    });

    test('spring frequency speeds up the response and damping limits overshoot', () => {
        function springAt (x: number): SpringJoint2D {
            const anchor = addBody(x, 96, ERigidBody2DType.Static);
            const body = addBody(x, 56);
            const joint = body.node.addComponent(SpringJoint2D);
            joint.connectedBody = anchor;
            joint.autoCalcDistance = false;
            joint.distance = 40;
            joint.frequency = 1;
            joint.dampingRatio = 0.9;
            joint.apply();
            return joint;
        }

        const soft = springAt(0);
        const stiff = springAt(64);
        const undamped = springAt(128);
        stiff.frequency = 7;
        undamped.frequency = 7;
        undamped.dampingRatio = 0;
        for (const joint of [soft, stiff, undamped]) {
            joint.node.setPosition(joint.node.position.x, 24, 0);
            joint.body!.wakeUp();
        }

        let dampedPeak = 24;
        let undampedPeak = 24;
        for (let frame = 0; frame < 36; frame++) {
            advance(1);
            if (frame === 7) {
                expect(stiff.node.worldPosition.y).toBeGreaterThan(soft.node.worldPosition.y + 8);
            }
            dampedPeak = Math.max(dampedPeak, stiff.node.worldPosition.y);
            undampedPeak = Math.max(undampedPeak, undamped.node.worldPosition.y);
        }
        expect(dampedPeak).toBeGreaterThan(54);
        expect(undampedPeak).toBeGreaterThan(dampedPeak + 5);
    });

    test('fixed joint frequency allows angular deflection and damping limits it', () => {
        function weldAt (x: number): FixedJoint2D {
            const anchor = addBody(x, 80, ERigidBody2DType.Static);
            const body = addBody(x, 80);
            const joint = body.node.addComponent(FixedJoint2D);
            joint.connectedBody = anchor;
            joint.frequency = 0;
            joint.dampingRatio = 1;
            joint.apply();
            return joint;
        }

        const rigid = weldAt(0);
        const damped = weldAt(64);
        const undamped = weldAt(128);
        damped.frequency = 3;
        undamped.frequency = 3;
        undamped.dampingRatio = 0;
        for (const joint of [rigid, damped, undamped]) {
            joint.body!.applyAngularImpulse(1, true);
        }

        let dampedPeak = 0;
        let undampedPeak = 0;
        for (let frame = 0; frame < 20; frame++) {
            advance(1);
            expect(Math.abs(rigid.node.getAngle2D())).toBeLessThan(0.5);
            dampedPeak = Math.max(dampedPeak, Math.abs(damped.node.getAngle2D()));
            undampedPeak = Math.max(undampedPeak, Math.abs(undamped.node.getAngle2D()));
        }
        expect(dampedPeak).toBeGreaterThan(1);
        expect(undampedPeak).toBeGreaterThan(dampedPeak + 3);
    });

    test('hinge motor torque and enable switch change the actual rotation', () => {
        const anchor = addBody(0, 80, ERigidBody2DType.Static);
        const body = addBody(0, 80);
        const joint = body.node.addComponent(HingeJoint2D);
        joint.connectedBody = anchor;
        joint.maxMotorTorque = 0;
        joint.motorSpeed = 90;
        joint.enableMotor = true;
        joint.apply();
        advance(12);
        expect(body.node.getAngle2D()).toBeCloseTo(0, 1);
        joint.maxMotorTorque = 100;
        body.wakeUp();
        advance(16);
        expect(Math.abs(body.node.getAngle2D())).toBeGreaterThan(15);
        const angle = body.node.getAngle2D();
        joint.enableMotor = false;
        body.angularVelocity = 0;
        advance(16);
        expect(body.node.getAngle2D()).toBeCloseTo(angle, 2);
    });

    test('slider computes its automatic angle and the active motor moves along the selected axis', () => {
        const anchor = addBody(24, 112, ERigidBody2DType.Static);
        const body = addBody(0, 80);
        const joint = body.node.addComponent(SliderJoint2D);
        joint.connectedBody = anchor;
        expect(joint.autoCalcAngle).toBe(true);
        expect(joint.angle).toBeCloseTo(53.1301, 3);
        joint.autoCalcAngle = false;
        joint.angle = 0;
        joint.connectedAnchor.set(-24, -32);
        joint.maxMotorForce = 0;
        joint.motorSpeed = 1;
        joint.enableMotor = true;
        joint.apply();
        advance(12);
        expect(body.node.worldPosition.x).toBeCloseTo(0, 1);
        joint.maxMotorForce = 100;
        body.wakeUp();
        advance(20);
        expect(Math.abs(body.node.worldPosition.x)).toBeGreaterThan(5);
        expect(body.node.worldPosition.y).toBeCloseTo(80, 0);
        const firstDirection = Math.sign(body.linearVelocity.x);
        joint.motorSpeed = -1;
        body.wakeUp();
        advance(16);
        expect(Math.sign(body.linearVelocity.x)).toBe(-firstDirection);
    });

    test('wheel motor obeys its torque and enable settings without moving its pivot', () => {
        const anchor = addBody(0, 80, ERigidBody2DType.Static);
        const body = addBody(0, 80);
        const joint = body.node.addComponent(WheelJoint2D);
        joint.connectedBody = anchor;
        joint.angle = 90;
        joint.frequency = 4;
        joint.dampingRatio = 0.8;
        joint.maxMotorTorque = 0;
        joint.motorSpeed = 90;
        joint.enableMotor = true;
        joint.apply();
        advance(15);
        expect(body.angularVelocity).toBeCloseTo(0, 4);
        joint.maxMotorTorque = 100;
        body.wakeUp();
        advance(15);
        expect(Math.abs(body.angularVelocity)).toBeGreaterThan(0.5);
        const firstDirection = Math.sign(body.angularVelocity);
        joint.motorSpeed = -90;
        body.wakeUp();
        advance(15);
        expect(Math.sign(body.angularVelocity)).toBe(-firstDirection);
        joint.enableMotor = false;
        body.angularVelocity = 0;
        advance(15);
        expect(body.angularVelocity).toBeCloseTo(0, 4);
        expect(body.node.worldPosition.x).toBeCloseTo(0, 2);
        expect(body.node.worldPosition.y).toBeCloseTo(80, 2);
    });
});

describe.each(['box2d', 'box2d-wasm'])('%s legacy joint API', (backend) => {
    beforeEach(() => useBackend(backend));

    test('relative joint calculates authored offsets and follows edited targets', () => {
        const anchor = addBody(10, 80, ERigidBody2DType.Static);
        const body = addBody(30, 90);
        body.node.angle = 25;
        const joint = anchor.node.addComponent(RelativeJoint2D);
        joint.connectedBody = body;
        expect(joint.autoCalcOffset).toBe(true);
        expect(joint.linearOffset).toEqual(new Vec2(20, 10));
        expect(joint.angularOffset).toBeCloseTo(25, 3);
        joint.autoCalcOffset = false;
        joint.linearOffset = new Vec2(40, 0);
        joint.angularOffset = -20;
        joint.maxForce = 100;
        joint.maxTorque = 60;
        joint.correctionFactor = 0.35;
        joint.apply();
        if (backend === 'box2d') {
            // The JS port consumes angular offset through the live setter.
            joint.angularOffset = -20;
        }
        advance(90);
        expect(body.node.worldPosition.x).toBeCloseTo(50, 0);
        expect(body.node.worldPosition.y).toBeCloseTo(80, 0);
        expect(body.node.getAngle2D()).toBeCloseTo(-20, 0);
        joint.angularOffset = 10;
        joint.linearOffset = new Vec2(-32, 0);
        body.wakeUp();
        advance(90);
        expect(body.node.worldPosition.x).toBeCloseTo(-22, 0);
        expect(body.node.getAngle2D()).toBeCloseTo(10, 0);
    });

    test('mouse joint attaches through the touch event and releases the body', () => {
        const anchor = addBody(0, 0, ERigidBody2DType.Static);
        anchor.node.name = 'Canvas';
        const body = addBody(0, 80);
        const joint = anchor.node.addComponent(MouseJoint2D);
        joint.frequency = 5;
        joint.dampingRatio = 0.8;
        joint.maxForce = 100;
        anchor.node.emit(NodeEventType.TOUCH_START, { getUILocation: () => new Vec2(0, 80) });
        expect(joint.connectedBody).toBe(body);
        expect(joint.impl?.impl).toBeTruthy();
        anchor.node.emit(NodeEventType.TOUCH_MOVE, { getUILocation: () => new Vec2(64, 80) });
        advance(75);
        expect(body.node.worldPosition.x).toBeCloseTo(64, 0);
        joint.target = new Vec2(32, 80);
        expect(joint.target).toEqual(new Vec2(32, 80));
        joint.frequency = 3;
        joint.dampingRatio = 1;
        joint.maxForce = 80;
        anchor.node.emit(NodeEventType.TOUCH_END);
        expect(joint.impl?.impl).toBeFalsy();
        body.linearVelocity = new Vec2(1, 0);
        advance(10);
        expect(body.node.worldPosition.x).toBeGreaterThan(68);
    });
});

test.each([MouseJoint2D, RelativeJoint2D])('Box2D v3 explicitly rejects $name before simulation', (type) => {
    useBackend('box2d-v3');
    const body = addBody(0, 80);
    expect(() => body.node.addComponent<Joint2D>(type)).toThrow('unavailable with Box2D v3');
});

describe('Box2D v3 joint lifecycle', () => {
    beforeEach(() => useBackend('box2d-v3'));

    function linkOverlappingBodies () {
        const a = addBody(0, 80);
        const b = addBody(16, 80);
        a.enabledContactListener = true;
        const onBegin = jest.fn();
        const first = a.node.getComponent(BoxCollider2D)!;
        const second = b.node.getComponent(BoxCollider2D)!;
        first.on(Contact2DType.BEGIN_CONTACT, onBegin);
        const joint = a.node.addComponent(FixedJoint2D);
        joint.connectedBody = b;
        joint.connectedAnchor.set(-16, 0);
        joint.apply();
        expect(joint.impl?.impl).toBeTruthy();
        return { a, b, joint, first, second, onBegin };
    }

    test.each(['disable', 'destroy', 'rebind'])('%s restores contact between stationary overlapping shapes', (action) => {
        const { b, joint, first, second, onBegin } = linkOverlappingBodies();
        advance(5);
        expect(b.node.worldPosition.x).toBe(16);
        expect(onBegin).not.toHaveBeenCalled();

        if (action === 'disable') {
            joint.enabled = false;
        } else if (action === 'destroy') {
            joint.destroy();
        } else {
            joint.connectedBody = addBody(-80, 80, ERigidBody2DType.Static);
            joint.connectedAnchor.set(80, 0);
            joint.apply();
            expect(joint.impl?.impl).toBeTruthy();
        }

        advance(5);
        expect(onBegin).toHaveBeenCalledTimes(1);
        expect(onBegin.mock.calls[0].slice(0, 2)).toEqual([first, second]);
        expect(b.node.worldPosition.x).toBeGreaterThan(16);
    });

    test('keeps contacts suppressed until the last blocking joint is disabled', () => {
        const { a, b, joint, onBegin } = linkOverlappingBodies();
        const other = a.node.addComponent(HingeJoint2D);
        other.connectedBody = b;
        other.connectedAnchor.set(-16, 0);
        other.apply();
        expect(other.impl?.impl).toBeTruthy();
        advance(5);
        expect(onBegin).not.toHaveBeenCalled();

        joint.enabled = false;
        advance(5);
        expect(b.node.worldPosition.x).toBe(16);
        expect(onBegin).not.toHaveBeenCalled();

        other.enabled = false;
        advance(5);
        expect(onBegin).toHaveBeenCalledTimes(1);
    });
});
