/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

/* eslint-disable @typescript-eslint/no-unsafe-return */
import { EDITOR, DEBUG, TEST, EDITOR_NOT_IN_PREVIEW } from 'internal:constants';
import { IRigidBody2D } from '../spec/i-rigid-body';
import { IBoxShape, ICircleShape, IPolygonShape, IBaseShape } from '../spec/i-physics-shape';
import { IPhysicsWorld } from '../spec/i-physics-world';
import { debug, errorID, log } from '../../core';
import { HAS_BOX2D_V3 } from './box2d-v3-support';
import { ECollider2DType, EJoint2DType  } from './physics-types';
import { IJoint2D, IDistanceJoint, ISpringJoint, IFixedJoint, IMouseJoint,
    IRelativeJoint, ISliderJoint, IWheelJoint, IHingeJoint } from '../spec/i-physics-joint';

// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
export type IPhysicsEngineId = 'builtin' | 'box2d' | 'box2d-wasm' | 'box2d-v3' | string;

interface IPhysicsWrapperObject {
    PhysicsWorld: any,
    RigidBody?: any,

    BoxShape?: any,
    CircleShape?: any,
    PolygonShape?: any,
    CapsuleShape?: any,

    DistanceJoint?: any,
    FixedJoint?: any,
    MouseJoint?: any,
    SpringJoint?: any,
    RelativeJoint?: any,
    SliderJoint?: any,
    WheelJoint?: any,
    HingeJoint?: any,
}

interface IPhysicsBackend { [key: string]: IPhysicsWrapperObject; }

let initializeV3World: ((world: IPhysicsWorld) => void) | undefined;

/** @engineInternal */
export function setV3WorldInitializer (initialize: typeof initializeV3World): void {
    initializeV3World = initialize;
}

export interface IPhysicsSelector {
    /**
     * @en
     * The id of the physics engine being used by the physics system.
     * @zh
     * 物理系统正在使用的物理引擎的唯一标志。
     */
    readonly id: IPhysicsEngineId,

    /**
     * @en
     * The wrapper of the physics engine being used by the physics system.
     * @zh
     * 物理系统使用的物理引擎的封装层。
     */
    readonly wrapper: IPhysicsWrapperObject,

    /**
     * @en
     * All physics engine backends that the physics module has registered.
     * @zh
     * 物理模块已注册的所有物理引擎后端。
     */
    readonly backend: IPhysicsBackend,

    /**
     * @en
     * An instance of the physical world through which you can access the lowlevel objects.
     * @zh
     * 物理世界实例，通过它可以访问到底层对象。
     */
    readonly physicsWorld: IPhysicsWorld | null;

    /**
     * @en
     * Register a backend. The last legacy backend registered before initialization takes precedence.
     * @zh 注册后端。系统优先使用初始化前最后注册的传统后端。
     */
    register: (id: IPhysicsEngineId, wrapper: IPhysicsWrapperObject) => void,

    /**
     * @en Recreate the world with a registered backend after releasing the previous scene's physics components.
     * Choose Box2D v2 or v3 in Feature Cropping. A game cannot switch between these versions at runtime.
     * @zh 释放旧场景的物理组件之后，使用已注册的后端重建物理世界。
     * 请在功能裁剪中选择 Box2D v2 或 v3，游戏运行时不能切换这两个版本。
     */
    switchTo: (id: IPhysicsEngineId) => void,

    // polyfill
    [x: string]: any,
}

function checkBackendSelection (id: IPhysicsEngineId): void {
    // The editor and source-level tests may inspect more than one implementation.
    if (!EDITOR && !TEST && selector.id && id !== selector.id && (id === 'box2d-v3' || selector.id === 'box2d-v3')) {
        throw new Error('Select Box2D v3 in Feature Cropping. Switching to or from v3 at runtime is unsupported.');
    }
}

function register (id: IPhysicsEngineId, wrapper: IPhysicsWrapperObject): void {
    checkBackendSelection(id);
    if (!EDITOR && !TEST) debug(`[PHYSICS2D]: register ${id}.`);
    selector.backend[id] = wrapper;
    const selectableAtStartup = !selector.physicsWorld && (id !== 'box2d-v3' || !selector.id);
    if (selectableAtStartup || selector.id === id) {
        const mutableSelector = selector as Mutable<IPhysicsSelector>;
        mutableSelector.id = id;
        mutableSelector.wrapper = wrapper;
    }
}

function switchTo (id: IPhysicsEngineId): void {
    checkBackendSelection(id);
    const mutableSelector = selector as Mutable<IPhysicsSelector>;
    const previousWorld = selector.physicsWorld;
    const nextWrapper = previousWorld && id !== selector.id ? selector.backend[id] : undefined;
    // Keep the current world and its backend together until the next world is ready.
    const nextWorld = createPhysicsWorld(nextWrapper ?? selector.wrapper);
    const nextId = nextWrapper ? id : selector.id;
    if (HAS_BOX2D_V3 && previousWorld && nextId === 'box2d-v3') {
        try {
            initializeV3World?.(nextWorld);
        } catch (error) {
            nextWorld.destroy?.();
            throw error;
        }
    }
    // Legacy callers may keep a reference to the old world across switchTo().
    if (HAS_BOX2D_V3 && (selector.id === 'box2d-v3' || nextId === 'box2d-v3')) previousWorld?.destroy?.();
    if (nextWrapper) {
        if (!TEST) debug(`[PHYSICS2D]: switch from ${selector.id} to ${id}.`);
        mutableSelector.id = id;
        mutableSelector.wrapper = nextWrapper;
    } else if (!EDITOR && !TEST) {
        debug(`[PHYSICS2D]: using ${mutableSelector.id}.`);
    }
    mutableSelector.physicsWorld = nextWorld;
}

/**
 * @en
 * The physics selector is used to register and switch the physics engine backend.
 * @zh
 * 物理选择器用于注册和切换物理引擎后端。
 */
export const selector: IPhysicsSelector = {
    id: '',
    switchTo,
    register,
    wrapper: {} as any,
    backend: {} as any,
    physicsWorld: null as any,

    /// hide for now ///
    runInEditor: !EDITOR,
};

const FUNC = (...v: any): any => 0 as any;
const ENTIRE_WORLD: IPhysicsWorld = {
    impl: null,
    debugDrawFlags: 0,
    setGravity: FUNC,
    setAllowSleep: FUNC,
    step: FUNC,
    syncPhysicsToScene: FUNC,
    syncSceneToPhysics: FUNC,
    raycast: FUNC,
    testPoint: FUNC,
    testAABB: FUNC,
    drawDebug: FUNC,
    clearContacts: FUNC,
};

export function checkPhysicsModule (obj: any): boolean {
    if (DEBUG && !TEST && !EDITOR_NOT_IN_PREVIEW && obj == null) {
        errorID(9600);
        return true;
    }
    return false;
}

export function createPhysicsWorld (wrapper = selector.wrapper): IPhysicsWorld {
    if (DEBUG && checkPhysicsModule(wrapper.PhysicsWorld)) { return ENTIRE_WORLD; }
    return new wrapper.PhysicsWorld();
}

const EntireBody: IRigidBody2D = {
    impl: null as any,
    rigidBody: null as any,
    isAwake: false,
    isSleeping: false,

    initialize: FUNC,

    setType: FUNC,

    setLinearDamping: FUNC,
    setAngularDamping: FUNC,
    setGravityScale: FUNC,
    setFixedRotation: FUNC,
    setAllowSleep: FUNC,

    isActive: FUNC,
    setActive: FUNC,

    wakeUp: FUNC,
    sleep: FUNC,

    getMass: FUNC,
    getInertia: FUNC,

    getLinearVelocity: FUNC,
    setLinearVelocity: FUNC,
    getLinearVelocityFromWorldPoint: FUNC,
    getAngularVelocity: FUNC,
    setAngularVelocity: FUNC,

    getLocalVector: FUNC,
    getWorldVector: FUNC,
    getLocalPoint: FUNC,
    getWorldPoint: FUNC,

    getLocalCenter: FUNC,
    getWorldCenter: FUNC,

    applyForce: FUNC,
    applyForceToCenter: FUNC,
    applyTorque: FUNC,
    applyLinearImpulse: FUNC,
    applyLinearImpulseToCenter: FUNC,
    applyAngularImpulse: FUNC,

    onEnable: FUNC,
    onDisable: FUNC,
    onDestroy: FUNC,
};

export function createRigidBody (): IRigidBody2D {
    const PHYSICS_2D_BUILTIN = selector.id === 'builtin';

    if (PHYSICS_2D_BUILTIN) {
        return EntireBody;
    } else {
        if (DEBUG && checkPhysicsModule(selector.wrapper.RigidBody)) { return EntireBody; }
        return new selector.wrapper.RigidBody();
    }
}

// shapes
const CREATE_COLLIDER_PROXY = { INITED: false };

interface IEntireShape extends IBoxShape, ICircleShape, IPolygonShape { }
const ENTIRE_SHAPE: IEntireShape = {
    impl: null,
    collider: null as unknown as any,
    worldAABB: null as unknown as any,
    worldPoints: null as unknown as any,
    worldPosition: null as unknown as any,
    worldRadius: null as unknown as any,

    initialize: FUNC,
    apply: FUNC,

    onLoad: FUNC,
    onEnable: FUNC,
    onDisable: FUNC,
    onDestroy: FUNC,
    onGroupChanged: FUNC,
};

export function createShape (type: ECollider2DType): IBaseShape {
    initColliderProxy();
    return CREATE_COLLIDER_PROXY[type]();
}

function initColliderProxy (): void {
    if (CREATE_COLLIDER_PROXY.INITED) return;
    CREATE_COLLIDER_PROXY.INITED = true;

    CREATE_COLLIDER_PROXY[ECollider2DType.BOX] = function createBoxShape (): IBoxShape {
        if (DEBUG && checkPhysicsModule(selector.wrapper.BoxShape)) { return ENTIRE_SHAPE; }
        return new selector.wrapper.BoxShape();
    };

    CREATE_COLLIDER_PROXY[ECollider2DType.CIRCLE] = function createCircleShape (): ICircleShape {
        if (DEBUG && checkPhysicsModule(selector.wrapper.CircleShape)) { return ENTIRE_SHAPE; }
        return new selector.wrapper.CircleShape();
    };

    CREATE_COLLIDER_PROXY[ECollider2DType.POLYGON] = function createPolygonShape (): IPolygonShape {
        if (DEBUG && checkPhysicsModule(selector.wrapper.PolygonShape)) { return ENTIRE_SHAPE; }
        return new selector.wrapper.PolygonShape();
    };

    if (HAS_BOX2D_V3) {
        CREATE_COLLIDER_PROXY[ECollider2DType.CAPSULE] = function createCapsuleShape (): IBaseShape {
            if (!selector.wrapper.CapsuleShape) {
                throw new Error('CapsuleCollider2D requires the Box2D v3 backend.');
            }
            return new selector.wrapper.CapsuleShape();
        };
    }
}

// joints
const jointTypes = {
    [EJoint2DType.DISTANCE]: 'DistanceJoint',
    [EJoint2DType.SPRING]: 'SpringJoint',
    [EJoint2DType.WHEEL]: 'WheelJoint',
    [EJoint2DType.MOUSE]: 'MouseJoint',
    [EJoint2DType.FIXED]: 'FixedJoint',
    [EJoint2DType.SLIDER]: 'SliderJoint',
    [EJoint2DType.RELATIVE]: 'RelativeJoint',
    [EJoint2DType.HINGE]: 'HingeJoint',
} as const;

interface IEntireJoint extends IDistanceJoint, IFixedJoint, IMouseJoint, ISpringJoint, IRelativeJoint, ISliderJoint, IWheelJoint, IHingeJoint { }
const ENTIRE_JOINT: IEntireJoint = {
    impl: null,

    initialize: FUNC,
    apply: FUNC,

    setDampingRatio: FUNC,
    setFrequency: FUNC,
    setMaxForce: FUNC,
    setTarget: FUNC,
    setDistance: FUNC,
    setAngularOffset: FUNC,
    setCorrectionFactor: FUNC,
    setLinearOffset: FUNC,
    setMaxLength: FUNC,
    setMaxTorque: FUNC,
    setLowerLimit: FUNC,
    setUpperLimit: FUNC,
    setMaxMotorForce: FUNC,
    setMaxMotorTorque: FUNC,
    setMotorSpeed: FUNC,
    enableLimit: FUNC,
    enableMotor: FUNC,
    setLowerAngle: FUNC,
    setUpperAngle: FUNC,
};

export function createJoint (type: EJoint2DType): IJoint2D {
    // The active backend can change between scenes. Only cache the type-to-wrapper mapping.
    if (selector.id === 'builtin') return ENTIRE_JOINT;
    if (type === EJoint2DType.None) throw new Error('Cannot create a joint without a joint type.');
    const Joint = selector.wrapper[jointTypes[type]];
    if (DEBUG && checkPhysicsModule(Joint)) return ENTIRE_JOINT;
    return new Joint();
}
