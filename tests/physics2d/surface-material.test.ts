import { Box2D3, EPhysicsMaterialCombine2D } from '../../exports/physics-2d-box2d-v3';
import { Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { Node, Scene } from '../../cocos/scene-graph';
import { deserialize } from '../../cocos/serialization';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import {
    BoxCollider2D, CircleCollider2D, Contact2DType, IPhysics2DContact, PhysicsSystem2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-wasm';

const dt = 1 / 60;
const Combine = EPhysicsMaterialCombine2D;
let scene: Scene;

function useBackend (backend = 'box2d-v3'): PhysicsSystem2D {
    scene = new Scene(backend);
    director.runSceneImmediate(scene);
    selector.switchTo(backend);
    const system = PhysicsSystem2D.instance;
    system.gravity = new Vec2(0, -320);
    system.allowSleep = true;
    system.resetAccumulator();
    return system;
}

function addNode (name: string, y: number): Node {
    const node = new Node(name);
    node.setPosition(0, y, 0);
    scene.addChild(node);
    return node;
}

function addFloor (): BoxCollider2D {
    const floor = addNode('Floor', -8).addComponent(BoxCollider2D);
    floor.size.set(1600, 16);
    floor.friction = 0.8;
    floor.apply();
    return floor;
}

function addBody (y: number): RigidBody2D {
    return addNode('Sample', y).addComponent(RigidBody2D);
}

function tick (frames: number): void {
    for (let frame = 0; frame < frames; frame++) director.tick(dt);
}

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await Promise.all([waitForBox2dWasmInstantiation(), waitForBox2D3()]);
    PhysicsSystem2D.constructAndRegister();
});

test('deserializes the authored settings and preserves legacy collider defaults', () => {
    const original = deserialize({ __type__: 'cc.BoxCollider2D', _friction: 0.7, _restitution: 0.2 }) as BoxCollider2D;
    expect(original.friction).toBe(0.7);
    expect(original.restitution).toBe(0.2);
    expect(Box2D3.collider(original).rollingResistance).toBe(0);
    expect(Box2D3.collider(original).tangentSpeed).toBe(0);
    expect(Box2D3.collider(original).frictionCombine).toBe(Combine.Default);
    expect(Box2D3.collider(original).restitutionCombine).toBe(Combine.Default);
    const authored = deserialize({
        __type__: 'cc.BoxCollider2D',
        _box2dV3: {
            __type__: 'cc.Box2D3ColliderOptions',
            rollingResistance: 0.45,
            tangentSpeed: -2,
            frictionCombine: Combine.Minimum,
            restitutionCombine: Combine.Multiply,
        },
    }) as BoxCollider2D;
    expect(Box2D3.collider(authored).rollingResistance).toBe(0.45);
    expect(Box2D3.collider(authored).tangentSpeed).toBe(-2);
    expect(Box2D3.collider(authored).frictionCombine).toBe(Combine.Minimum);
    expect(Box2D3.collider(authored).restitutionCombine).toBe(Combine.Multiply);
});

test.each([
    [Combine.Default, Combine.Default, 0.4, 0.8],
    [Combine.Average, Combine.Default, 0.5, 0.5],
    [Combine.Average, Combine.Minimum, 0.2, 0.2],
    [Combine.Multiply, Combine.Minimum, 0.16, 0.16],
    [Combine.Multiply, Combine.Maximum, 0.8, 0.8],
] as const)('reports mixed material %s/%s and uses that restitution to bounce', (floorMode, sampleMode, friction, restitution) => {
    const system = useBackend();
    expect(system.supportsSurfaceMaterial).toBe(true);
    system.configureSolver({ restitutionThreshold: 0.1 });
    const floor = addFloor();
    floor.restitution = 0.8;
    Box2D3.collider(floor).frictionCombine = floorMode;
    Box2D3.collider(floor).restitutionCombine = floorMode;
    floor.apply();
    const body = addBody(32);
    body.gravityScale = 0;
    body.enabledContactListener = true;
    const circle = body.node.addComponent(CircleCollider2D);
    circle.radius = 8;
    circle.friction = 0.2;
    circle.restitution = 0.2;
    Box2D3.collider(circle).frictionCombine = sampleMode;
    Box2D3.collider(circle).restitutionCombine = sampleMode;
    circle.apply();
    const onBegin = jest.fn();
    circle.on(Contact2DType.BEGIN_CONTACT, onBegin);
    body.linearVelocity = new Vec2(0, -4);

    let upwardSpeed = 0;
    for (let frame = 0; frame < 24; frame++) {
        tick(1);
        upwardSpeed = Math.max(upwardSpeed, body.linearVelocity.y);
    }

    expect(onBegin).toHaveBeenCalledTimes(1);
    const contact = onBegin.mock.calls[0][2] as IPhysics2DContact;
    expect(contact.getFriction()).toBeCloseTo(friction, 5);
    expect(contact.getRestitution()).toBeCloseTo(restitution, 5);
    expect(upwardSpeed).toBeCloseTo(4 * restitution, 1);
});

test('friction combine affects actual sliding motion', () => {
    function slideSpeed (mode: EPhysicsMaterialCombine2D): number {
        useBackend();
        const floor = addFloor();
        Box2D3.collider(floor).frictionCombine = mode;
        floor.apply();
        const body = addBody(16);
        body.fixedRotation = true;
        const box = body.node.addComponent(BoxCollider2D);
        box.size.set(32, 32);
        box.friction = 0;
        box.apply();
        body.linearVelocity = new Vec2(4, 0);
        tick(60);
        return body.linearVelocity.x;
    }
    expect(slideSpeed(Combine.Default)).toBeCloseTo(4, 3);
    expect(slideSpeed(Combine.Maximum)).toBeLessThan(0.1);
});

test('conveyor speeds of the two contacting surfaces add and reverse with the sign', () => {
    function runConveyor (surfaceSpeed: number): number {
        useBackend();
        const floor = addFloor();
        Box2D3.collider(floor).tangentSpeed = surfaceSpeed;
        floor.apply();
        const body = addBody(16);
        body.enabledContactListener = true;
        body.fixedRotation = true;
        const box = body.node.addComponent(BoxCollider2D);
        box.size.set(32, 32);
        box.friction = 0.8;
        Box2D3.collider(box).tangentSpeed = surfaceSpeed / 2;
        box.apply();
        const onBegin = jest.fn();
        box.on(Contact2DType.BEGIN_CONTACT, onBegin);
        tick(60);
        expect(onBegin).toHaveBeenCalledTimes(1);
        const contact = onBegin.mock.calls[0][2] as IPhysics2DContact;
        expect(contact.getTangentSpeed()).toBeCloseTo(1.5 * surfaceSpeed, 5);
        return body.linearVelocity.x;
    }
    expect(runConveyor(0)).toBeCloseTo(0, 4);
    const positive = runConveyor(2);
    expect(positive).toBeCloseTo(3, 2);
    expect(runConveyor(-2)).toBeCloseTo(-positive, 2);
});

test('a runtime material edit affects an existing contact after applying the collider', () => {
    useBackend();
    const floor = addFloor();
    const body = addBody(16);
    body.fixedRotation = true;
    body.allowSleep = false;
    body.enabledContactListener = true;
    const box = body.node.addComponent(BoxCollider2D);
    box.size.set(32, 32);
    box.friction = 0.8;
    box.apply();
    const onBegin = jest.fn();
    const onEnd = jest.fn();
    box.on(Contact2DType.BEGIN_CONTACT, onBegin);
    box.on(Contact2DType.END_CONTACT, onEnd);
    tick(10);
    expect(onBegin).toHaveBeenCalledTimes(1);
    expect(body.linearVelocity.x).toBeCloseTo(0, 4);

    Box2D3.collider(floor).tangentSpeed = 2;
    tick(5);
    expect(body.linearVelocity.x).toBeCloseTo(0, 4);
    floor.apply();
    tick(60);

    expect(body.linearVelocity.x).toBeCloseTo(2, 2);
    expect(onBegin).toHaveBeenCalledTimes(2);
    expect(onEnd).toHaveBeenCalledTimes(1);
    const originalContact = onEnd.mock.calls[0][2] as IPhysics2DContact;
    const updatedContact = onBegin.mock.calls[1][2] as IPhysics2DContact;
    expect(originalContact.getTangentSpeed()).toBe(0);
    expect(updatedContact.getTangentSpeed()).toBe(2);
});

test('rolling resistance slows a circle on a level floor', () => {
    function roll (rollingResistance: number): number {
        useBackend();
        const floor = addFloor();
        Box2D3.collider(floor).rollingResistance = rollingResistance;
        floor.apply();
        const body = addBody(16);
        const circle = body.node.addComponent(CircleCollider2D);
        circle.radius = 16;
        circle.friction = 0.8;
        circle.apply();
        body.linearVelocity = new Vec2(3, 0);
        body.angularVelocity = -6;
        tick(90);
        return Math.abs(body.angularVelocity);
    }
    expect(roll(0)).toBeGreaterThan(4);
    expect(roll(0.25)).toBeLessThan(2);
});

test.each(['box2d', 'box2d-wasm'])('%s keeps legacy fixtures and rejects advanced values on apply', (backend) => {
    const system = useBackend(backend);
    const floor = addFloor();
    expect(system.supportsSurfaceMaterial).toBe(false);
    expect(system.testPoint(new Vec2(0, -8))).toContain(floor);
    Box2D3.collider(floor).tangentSpeed = 1;
    expect(() => floor.apply()).toThrow('require the Box2D v3 backend');
    expect(system.testPoint(new Vec2(0, -8))).toContain(floor);
    Box2D3.collider(floor).tangentSpeed = 0;
    expect(() => floor.apply()).not.toThrow();
});

test('rejects invalid authored values before replacing the collider geometry', () => {
    const system = useBackend();
    const floor = addFloor();
    Box2D3.collider(floor).rollingResistance = -0.5;
    expect(() => floor.apply()).toThrow(RangeError);
    Box2D3.collider(floor).rollingResistance = 0;
    Box2D3.collider(floor).tangentSpeed = Infinity;
    expect(() => floor.apply()).toThrow(RangeError);
    Box2D3.collider(floor).tangentSpeed = 0;
    Box2D3.collider(floor).frictionCombine = 99 as EPhysicsMaterialCombine2D;
    expect(() => floor.apply()).toThrow(RangeError);
    expect(system.testPoint(new Vec2(0, -8))).toContain(floor);
});
