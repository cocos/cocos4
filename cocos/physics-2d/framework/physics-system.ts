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

import { BUILD, EDITOR_NOT_IN_PREVIEW, LOAD_BOX2D_MANUALLY } from 'internal:constants';
import { System, Vec2, IVec2Like, Rect, Eventify, Enum, settings, cclegacy, SettingsCategory, SystemPriority } from '../../core';
import { createPhysicsWorld, selector, setV3WorldInitializer, IPhysicsSelector } from './physics-selector';

import { HAS_BOX2D_V3 } from './box2d-v3-support';
import { DelayEvent } from './physics-internal-types';
import { ICollisionMatrix } from '../../physics/framework/physics-config';
import { CollisionMatrix } from '../../physics/framework/collision-matrix';
import { ERaycast2DType, RaycastResult2D, PHYSICS_2D_PTM_RATIO, PhysicsGroup2D } from './physics-types';
import type { IBox2D3SolverOptions, IColliderIntersection2D, IPhysics2DSolverOptions, ShapeCastGeometry2D } from './physics-types';
import { Collider2D } from './components/colliders/collider-2d';
import { director, DirectorEvent } from '../../game';
import type { IBox2D3World } from '../spec/i-box2d-v3';
import type { IPhysicsWorld } from '../spec/i-physics-world';

let instance: PhysicsSystem2D | null = null;
cclegacy.internal.PhysicsGroup2D = PhysicsGroup2D;

const DEFAULT_ITERATIONS = 10;

function usesIterations (backend: string): boolean {
    return backend === 'box2d' || backend === 'box2d-wasm' || backend === 'box2d-jsb';
}

// Inspect all supplied keys before applying settings from either backend.
type SolverOptions = IPhysics2DSolverOptions & IBox2D3SolverOptions;

const v3SolverOptions = {
    restitutionThreshold: 'setRestitutionThreshold',
    hitEventThreshold: 'setHitEventThreshold',
    maximumLinearSpeed: 'setMaximumLinearSpeed',
    solverSubStepCount: 'setSolverSubStepCount',
    contactTuning: 'setContactTuning',
} as const;

const worldSolverOptions = {
    continuousCollision: 'setContinuousCollision',
    warmStarting: 'setWarmStarting',
    ...(HAS_BOX2D_V3 ? v3SolverOptions : {}),
} as const;

function applyWorldSolverOptions (world: IPhysicsWorld, options: SolverOptions): void {
    const { continuousCollision, warmStarting } = options;
    if (continuousCollision !== undefined) world.setContinuousCollision?.(continuousCollision);
    if (warmStarting !== undefined) world.setWarmStarting?.(warmStarting);
    if (!HAS_BOX2D_V3 || !PhysicsSystem2D.PHYSICS_BOX2D_V3) return;
    const v3 = world as IBox2D3World;
    const { restitutionThreshold, hitEventThreshold, maximumLinearSpeed, solverSubStepCount, contactTuning } = options;
    if (restitutionThreshold !== undefined) v3.setRestitutionThreshold(restitutionThreshold);
    if (hitEventThreshold !== undefined) v3.setHitEventThreshold(hitEventThreshold);
    if (maximumLinearSpeed !== undefined) v3.setMaximumLinearSpeed(maximumLinearSpeed);
    if (solverSubStepCount !== undefined) v3.setSolverSubStepCount(solverSubStepCount);
    if (contactTuning) v3.setContactTuning(contactTuning.hertz, contactTuning.dampingRatio, contactTuning.pushSpeed);
}

function validateIterations (option: string, value: number | undefined, min: number): void {
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > 0x7fffffff)) {
        throw new RangeError(`"${option}" must be an integer between ${min} and 2147483647.`);
    }
}

function validateV3SolverOptions (options: IBox2D3SolverOptions): void {
    const { restitutionThreshold, hitEventThreshold, maximumLinearSpeed, contactTuning } = options;
    if (contactTuning !== undefined && (!contactTuning || typeof contactTuning !== 'object'
        || contactTuning.hertz === undefined || contactTuning.dampingRatio === undefined || contactTuning.pushSpeed === undefined)) {
        throw new TypeError('"contactTuning" requires "hertz", "dampingRatio" and "pushSpeed".');
    }
    for (const [option, value] of [
        ['restitutionThreshold', restitutionThreshold],
        ['hitEventThreshold', hitEventThreshold],
        ['maximumLinearSpeed', maximumLinearSpeed],
        ['contactTuning.hertz', contactTuning?.hertz],
        ['contactTuning.dampingRatio', contactTuning?.dampingRatio],
        ['contactTuning.pushSpeed', contactTuning?.pushSpeed],
    ] as const) {
        if (value !== undefined && (!Number.isFinite(value) || value < 0 || !Number.isFinite(Math.fround(value)))) {
            throw new RangeError(`"${option}" must be a non-negative finite number.`);
        }
    }
    if (maximumLinearSpeed !== undefined && Math.fround(maximumLinearSpeed) === 0) {
        throw new RangeError('"maximumLinearSpeed" must be greater than zero.');
    }
}

export class PhysicsSystem2D extends Eventify(System) {
    /**
     * @en
     * Gets or sets whether the physical system is enabled, which can be used to pause or continue running the physical system.
     * @zh
     * 获取或设置是否启用物理系统，可以用于暂停或继续运行物理系统。
     */
    get enable (): boolean {
        return this._enable;
    }
    set enable (value: boolean) {
        this._enable = value;
    }

    /**
     * @en
     * Whether the system allows automatic sleep. Defaults to true. Box2D v2 retains the
     * requested value but always allows world sleep. Use RigidBody2D.allowSleep per body.
     * @zh
     * 获取或设置是否允许自动休眠，默认为 true。Box2D v2 保留设置值，但世界始终允许休眠，
     * 可通过 RigidBody2D.allowSleep 控制单个刚体。
     */
    get allowSleep (): boolean {
        return this._allowSleep;
    }
    set allowSleep (v: boolean) {
        this._allowSleep = v;
        if (!EDITOR_NOT_IN_PREVIEW) {
            this.physicsWorld.setAllowSleep(v);
        }
    }

    /**
     * @en
     * Gets or sets the value of gravity in the physical world, which defaults to (0, -10).
     * @zh
     * 获取或设置物理世界的重力数值，默认为 (0, -10)。
     */
    get gravity (): Vec2 {
        return this._gravity;
    }
    set gravity (gravity: Vec2) {
        this._gravity.set(gravity);
        if (!EDITOR_NOT_IN_PREVIEW) {
            this._setWorldGravity(this.physicsWorld);
        }
    }

    private _setWorldGravity (world: IPhysicsWorld): void {
        world.setGravity(new Vec2(this._gravity.x / PHYSICS_2D_PTM_RATIO, this._gravity.y / PHYSICS_2D_PTM_RATIO));
    }

    /**
     * @en
     * Gets or sets how many fixed physics ticks can be simulated in one frame.
     * @zh
     * 获取或设置一帧内最多模拟多少个固定物理步。
     */
    get maxSubSteps (): number {
        return this._maxSubSteps;
    }

    set maxSubSteps (value: number) {
        this._maxSubSteps = value;
    }

    /**
     * @en
     * Gets or sets the fixed delta time consumed by each simulation step.
     * @zh
     * 获取或设置每步模拟消耗的固定时间。
     */
    get fixedTimeStep (): number {
        return this._fixedTimeStep;
    }

    set fixedTimeStep (value: number) {
        this._fixedTimeStep = value;
    }

    /**
     * @en
     * Turn on or off the automatic simulation.
     * @zh
     * 获取或设置是否自动模拟。
     */
    get autoSimulation (): boolean {
        return this._autoSimulation;
    }

    set autoSimulation (value: boolean) {
        this._autoSimulation = value;
    }

    get debugDrawFlags (): number {
        return this.physicsWorld.debugDrawFlags;
    }
    set debugDrawFlags (v) {
        this.physicsWorld.debugDrawFlags = v;
    }

    /**
     * @en
     * The velocity iterations for the velocity constraint solver.
     * @zh
     * 速度更新迭代数。
     */
    public velocityIterations = DEFAULT_ITERATIONS;
    /**
     * @en
     * The position Iterations for the position constraint solver.
     * @zh
     * 位置迭代更新数。
     */
    public positionIterations = DEFAULT_ITERATIONS;

    /**
     * @en Returns whether the current backend supports a solver option.
     * @zh 查询当前后端是否支持指定的求解选项。
     */
    public supportsSolverOption (option: keyof IBox2D3SolverOptions | keyof IPhysics2DSolverOptions): boolean;
    public supportsSolverOption (option: keyof IPhysics2DSolverOptions): boolean;
    public supportsSolverOption (option: keyof SolverOptions): boolean {
        if (option === 'velocityIterations' || option === 'positionIterations') {
            return usesIterations(selector.id);
        }
        if (option !== 'continuousCollision' && option !== 'warmStarting'
            && (!HAS_BOX2D_V3 || !PhysicsSystem2D.PHYSICS_BOX2D_V3)) return false;
        const setter = worldSolverOptions[option];
        return !!setter && typeof (this.physicsWorld as IBox2D3World)[setter] === 'function';
    }

    /**
     * @en Whether the backend reports opt-in collider hit events.
     * @zh 当前后端是否支持碰撞体主动启用的撞击事件。
     */
    get supportsHitEvents (): boolean {
        return HAS_BOX2D_V3 && this.supportsSolverOption('hitEventThreshold');
    }

    /**
     * @en Whether the backend supports force and torque thresholds for joint breaking.
     * @zh 当前后端是否支持按力和扭矩阈值断开关节。
     */
    get supportsJointBreakEvents (): boolean {
        return HAS_BOX2D_V3 && PhysicsSystem2D.PHYSICS_BOX2D_V3 && (this.physicsWorld as IBox2D3World).supportsJointBreakEvents === true;
    }

    /**
     * @en Applies solver options to the current physics world. Call outside the physics step.
     * Startup defaults can also be supplied as `physics.physics2D` in the game settings.
     * @zh 将求解选项应用于当前物理世界。请在物理步进之外调用。
     * 游戏设置中的 `physics.physics2D` 也可以提供启动配置。
     * @throws If an explicit option is unsupported by the selected backend or has an invalid value.
     */
    public configureSolver (options: IBox2D3SolverOptions): void;
    public configureSolver (options: IPhysics2DSolverOptions): void;
    public configureSolver (options: SolverOptions): void {
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new TypeError('Expected an object for 2D physics solver options.');
        }
        if (this.stepping || this.physicsWorld.isLocked?.()) {
            throw new Error('Configure the 2D physics solver outside the physics step.');
        }
        // Validate the entire request before mutating either the system or the backend.
        const config = { ...options };
        for (const key of Object.keys(config) as Array<keyof SolverOptions>) {
            const value = config[key];
            if (value === undefined) continue;
            if (!this.supportsSolverOption(key)) {
                throw new Error(`The 2D physics backend "${selector.id}" does not support "${key}".`);
            }
            if (key === 'velocityIterations' || key === 'positionIterations') {
                validateIterations(key, config[key], 0);
            } else if ((key === 'continuousCollision' || key === 'warmStarting') && typeof value !== 'boolean') {
                throw new TypeError(`"${key}" must be boolean.`);
            }
        }

        if (HAS_BOX2D_V3 && PhysicsSystem2D.PHYSICS_BOX2D_V3) {
            validateIterations('solverSubStepCount', config.solverSubStepCount, 1);
            validateV3SolverOptions(config);
            // Preserve explicit v3 tuning when recreating the same world.
            const configured = { ...this._v3SolverOptions };
            for (const option of Object.keys(worldSolverOptions) as Array<keyof typeof worldSolverOptions>) {
                const value = config[option];
                if (value !== undefined) Object.assign(configured, { [option]: value });
            }
            if (config.contactTuning) configured.contactTuning = { ...config.contactTuning };
            this._v3SolverOptions = configured;
        }
        applyWorldSolverOptions(this.physicsWorld, config);
        const { velocityIterations, positionIterations } = config;
        if (velocityIterations !== undefined) this.velocityIterations = velocityIterations;
        if (positionIterations !== undefined) this.positionIterations = positionIterations;
    }

    /**
     * @en
     * Gets the wrappered object of the physical world through which you can access the actual underlying object.
     * @zh
     * 获取物理世界的封装对象，通过它你可以访问到实际的底层对象。
     */
    public get physicsWorld (): IPhysicsWorld {
        return selector.physicsWorld!;
    }

    /**
     * @en
     * Gets the ID of the system.
     * @zh
     * 获取此系统的ID。
     */
    static readonly ID = 'PHYSICS_2D';

    static get PHYSICS_NONE (): boolean {
        return !selector.id;
    }

    static get PHYSICS_BUILTIN (): boolean {
        return selector.id === 'builtin';
    }

    static get PHYSICS_BOX2D (): boolean {
        return selector.id === 'box2d';
    }

    static get PHYSICS_BOX2D_WASM (): boolean {
        return selector.id === 'box2d-wasm';
    }

    static get PHYSICS_BOX2D_V3 (): boolean {
        return selector.id === 'box2d-v3';
    }

    /**
     * @en
     * Gets the predefined physics groups.
     * @zh
     * 获取预定义的物理分组。
     */
    public static get PhysicsGroup (): typeof PhysicsGroup2D {
        return PhysicsGroup2D;
    }

    /**
     * @en
     * Gets the physical system instance.
     * @zh
     * 获取物理系统实例。
     */
    static get instance (): PhysicsSystem2D {
        if (!instance) {
            instance = new PhysicsSystem2D();
        }
        return instance;
    }

    /**
     * @en
     * Gets the collision matrix。
     * @zh
     * 获取碰撞矩阵。
     */
    readonly collisionMatrix: ICollisionMatrix = new CollisionMatrix() as unknown as ICollisionMatrix;

    private _enable = true;
    private _allowSleep = true;
    private _maxSubSteps = 1;
    private _fixedTimeStep = 1.0 / 60.0;
    private _autoSimulation = true;
    private _accumulator = 0;
    private _steping = false;
    private _manualStep = false;
    private readonly _gravity = new Vec2(0, -10 * PHYSICS_2D_PTM_RATIO);
    private _v3SolverOptions?: IBox2D3SolverOptions;

    private _delayEvents: DelayEvent[] = [];
    private _pendingAttachments?: DelayEvent[];

    get stepping (): boolean {
        // Legacy backends only expose automatic steps through this property.
        return this._steping || (this._manualStep && PhysicsSystem2D.PHYSICS_BOX2D_V3);
    }

    private constructor () {
        super();

        const gravity = settings.querySettings(SettingsCategory.PHYSICS, 'gravity');
        if (gravity) {
            Vec2.copy(this._gravity, gravity as IVec2Like);
            this._gravity.multiplyScalar(PHYSICS_2D_PTM_RATIO);
        }
        this._allowSleep = settings.querySettings<boolean>(SettingsCategory.PHYSICS, 'allowSleep') ?? this._allowSleep;
        this._fixedTimeStep = settings.querySettings<number>(SettingsCategory.PHYSICS, 'fixedTimeStep') ?? this._fixedTimeStep;
        this._maxSubSteps = settings.querySettings<number>(SettingsCategory.PHYSICS, 'maxSubSteps') ?? this._maxSubSteps;
        this._autoSimulation = settings.querySettings<boolean>(SettingsCategory.PHYSICS, 'autoSimulation') ?? this._autoSimulation;
        const collisionMatrix = settings.querySettings(SettingsCategory.PHYSICS, 'collisionMatrix');
        if (collisionMatrix) {
            for (const i in collisionMatrix) {
                const bit = parseInt(i);
                const value = 1 << parseInt(i);
                this.collisionMatrix[`${value}`] = collisionMatrix[bit];
            }
        }

        const collisionGroups = settings.querySettings<Array<{ name: string, index: number }>>(SettingsCategory.PHYSICS, 'collisionGroups');
        if (collisionGroups) {
            const cg = collisionGroups;
            if (cg instanceof Array) {
                cg.forEach((v): void => { PhysicsGroup2D[v.name] = 1 << v.index; });
                Enum.update(PhysicsGroup2D);
            }
        }

        const mutableSelector = selector as Mutable<IPhysicsSelector>;
        mutableSelector.physicsWorld = createPhysicsWorld();

        this.gravity = this._gravity;
        this.allowSleep = this._allowSleep;
        const solverOptions = settings.querySettings<SolverOptions>(SettingsCategory.PHYSICS, 'physics2D');
        if (solverOptions != null) {
            this.configureSolver(solverOptions);
        }
        if (!HAS_BOX2D_V3) return;
        setV3WorldInitializer((world) => {
            world.debugDrawFlags = this.debugDrawFlags;
            if (!EDITOR_NOT_IN_PREVIEW) {
                this._setWorldGravity(world);
                world.setAllowSleep(this._allowSleep);
            }
            if (this._v3SolverOptions) applyWorldSolverOptions(world, this._v3SolverOptions);
        });
    }

    /**
    * @en
    * Perform a simulation of the physics system, which will now be performed automatically on each frame.
    * @zh
    * 执行一次物理系统的模拟，目前将在每帧自动执行一次。
    * @param deltaTime @en time step. @zh 与上一次执行相差的时间，目前为每帧消耗时间。
    */
    postUpdate (deltaTime: number): void {
        if (!this._enable) {
            return;
        }
        if (!this._autoSimulation) {
            return;
        }

        director.emit(DirectorEvent.BEFORE_PHYSICS);

        this.physicsWorld.syncSceneToPhysics();

        const { fixedTimeStep, velocityIterations, positionIterations } = this;
        this._accumulator += deltaTime;
        this._steping = true;
        try {
            let substepIndex = 0;
            // Legacy projects start stepping only after the accumulated time exceeds one tick.
            const v3 = HAS_BOX2D_V3 && PhysicsSystem2D.PHYSICS_BOX2D_V3;
            while (substepIndex++ < this._maxSubSteps && (v3 ? this._accumulator >= fixedTimeStep : this._accumulator > fixedTimeStep)) {
                if (director._compScheduler.hasFixedUpdates) {
                    // Run once per fixed tick, before the backend enters its internal solver substeps.
                    this._steping = false;
                    director._compScheduler.fixedUpdatePhase(fixedTimeStep);
                    this._steping = true;
                }
                this.physicsWorld.step(fixedTimeStep, velocityIterations, positionIterations);
                this._accumulator -= fixedTimeStep;
            }

            this._flushAfterStep();
            this.physicsWorld.syncPhysicsToScene();
            if (this.debugDrawFlags) this.physicsWorld.drawDebug();
        } finally {
            this._steping = false;
        }
        director.emit(DirectorEvent.AFTER_PHYSICS);
    }

    // eslint-disable-next-line @typescript-eslint/ban-types
    _callAfterStep (target: object, func: Function, deferAttachment = false): void {
        if (deferAttachment && this._manualStep && !this.stepping) {
            (this._pendingAttachments ??= []).push({ target, func });
        } else if (this.stepping) {
            this._delayEvents.push({
                target,
                func,
            });
        } else {
            func.call(target);
        }
    }

    private _flushAfterStep (): void {
        const events = this._delayEvents;
        try {
            // Legacy automatic steps process only the events queued by the simulation.
            const count = events.length;
            const drain = HAS_BOX2D_V3 && PhysicsSystem2D.PHYSICS_BOX2D_V3;
            for (let i = 0; i < (drain ? events.length : count); i++) {
                const event = events[i];
                event.func.call(event.target);
            }
        } finally {
            events.length = 0;
        }
    }

    /**
     * @en
     * Reset the accumulator of time to given value.
     * @zh
     * 重置时间累积总量为给定值。
     */
    resetAccumulator (time = 0): void {
        this._accumulator = time;
    }

    /**
     * @en
     * Perform simulation steps for the physics world.
     * @zh
     * 执行物理世界的模拟步进。
     * @param fixedTimeStep
     */
    step (fixedTimeStep: number): void {
        // Preserve the public stepping flag and callback timing for same-node colliders.
        const nested = this._manualStep;
        this._manualStep = true;
        let pending: DelayEvent[] | undefined;
        try {
            this.physicsWorld.step(fixedTimeStep, this.velocityIterations, this.positionIterations);
            if (HAS_BOX2D_V3 && PhysicsSystem2D.PHYSICS_BOX2D_V3 && !nested && !this._steping) {
                this._flushAfterStep();
            }
        } finally {
            this._manualStep = nested;
            if (!nested) {
                pending = this._pendingAttachments;
                this._pendingAttachments = undefined;
            }
        }
        if (pending) {
            for (const event of pending) event.func.call(event.target);
        }
    }

    /**
     * @en
     * Raycast the world for all colliders in the path of the ray.
     * The raycast ignores colliders that contain the starting point.
     * @zh
     * 检测哪些碰撞体在给定射线的路径上，射线检测将忽略包含起始点的碰撞体。
     * @method rayCast
     * @param {Vec2} p1 @en start point of the raycast. @zh 射线起点。
     * @param {Vec2} p2 @en end point of the raycast. @zh 射线终点。
     * @param {RayCastType} type - @en optional, default is RayCastType.Closest. @zh 可选，默认是RayCastType.Closest。
     * @param {number} mask - @en optional, default is 0xffffffff. @zh 可选，默认是0xffffffff。
     * @return {[PhysicsRayCastResult]}
     */
    raycast (p1: IVec2Like, p2: IVec2Like, type: ERaycast2DType = ERaycast2DType.Closest, mask = 0xffffffff): readonly Readonly<RaycastResult2D>[] {
        return this.physicsWorld.raycast(p1, p2, type, mask);
    }

    /**
     * @en Whether the current backend supports shape casts against the physics world.
     * @zh 当前后端是否支持在物理世界中做形状扫掠。
     */
    get supportsShapeCast (): boolean {
        return HAS_BOX2D_V3 && PhysicsSystem2D.PHYSICS_BOX2D_V3 && typeof (this.physicsWorld as IBox2D3World).shapeCast === 'function';
    }

    /**
     * @en Whether the backend supports rolling resistance, conveyor speed, and custom material combine modes.
     * @zh 当前后端是否支持滚动阻力、传送带切向速度与自定义材质合并方式。
     */
    get supportsSurfaceMaterial (): boolean {
        return HAS_BOX2D_V3 && PhysicsSystem2D.PHYSICS_BOX2D_V3 && (this.physicsWorld as IBox2D3World).supportsSurfaceMaterial === true;
    }

    /**
     * @en Whether the current backend supports independent rigid-body translation locks.
     * @zh 当前后端是否支持分别锁定刚体在世界 X、Y 轴上的平移。
     */
    get supportsMotionLocks (): boolean {
        return HAS_BOX2D_V3 && PhysicsSystem2D.PHYSICS_BOX2D_V3 && (this.physicsWorld as IBox2D3World).supportsMotionLocks === true;
    }

    /**
     * @en Sweeps a circle, box, or capsule by translation, keeping its orientation fixed.
     * Start and end are world positions in scene units. Zero-length casts and initially overlapping
     * fixtures are ignored. As with raycast, other fixtures of a split polygon can still be hit.
     * @zh 在保持朝向的情况下平移圆形、盒形或胶囊。起点和终点是以场景单位表示的世界坐标。
     * 忽略零长度扫掠及起点已重叠的夹具。与射线检测一样，多边形拆分后的其他夹具仍可能被命中。
     * @throws If the selected backend does not support shape casts or the geometry is invalid.
     */
    shapeCast (
        shape: ShapeCastGeometry2D,
        start: IVec2Like,
        end: IVec2Like,
        type: ERaycast2DType = ERaycast2DType.Closest,
        mask = 0xffffffff,
    ): readonly Readonly<RaycastResult2D>[] {
        if (!this.supportsShapeCast) {
            throw new Error('PhysicsSystem2D.shapeCast is only supported by the Box2D v3 backend.');
        }
        return (this.physicsWorld as IBox2D3World).shapeCast(shape, start, end, type, mask);
    }

    /**
     * @en Test which colliders contain the point.
     * @zh 检测给定点在哪些碰撞体内。
     */
    testPoint (p: Vec2): readonly Collider2D[] {
        return this.physicsWorld.testPoint(p);
    }

    /**
     * @en Test which colliders contain the point.
     * @zh 检测给定点在哪些碰撞体内。
     */
    testAABB (rect: Rect): readonly Collider2D[] {
        return this.physicsWorld.testAABB(rect);
    }

    /**
     * @en Whether the current backend supports geometric intersections of collider pairs.
     * @zh 当前后端是否支持查询两个碰撞体轮廓的几何相交信息。
     */
    get supportsColliderIntersections (): boolean {
        return typeof this.physicsWorld.intersectColliders === 'function';
    }

    /**
     * @en Intersects the current world boundaries of two initialized Builtin box, polygon, or circle colliders.
     * The query is independent of collision groups and contact events, and uses the latest node transforms.
     * Tangents follow the polygon's contour order or the circle's counterclockwise direction.
     * @zh 查询两个已初始化的 Builtin 盒形、多边形或圆形碰撞体当前的世界轮廓交点。
     * 查询使用最新节点变换，并独立于碰撞分组及接触事件。切线沿多边形点序或圆形的逆时针方向。
     * @throws If the current backend is unsupported or either collider has no initialized Builtin shape.
     */
    intersectColliders (a: Collider2D, b: Collider2D): IColliderIntersection2D {
        const world = this.physicsWorld;
        if (!world.intersectColliders) {
            throw new Error('PhysicsSystem2D.intersectColliders is only supported by the Builtin backend.');
        }
        return world.intersectColliders(a, b);
    }
    static constructAndRegister (): void {
        director.registerSystem(PhysicsSystem2D.ID, PhysicsSystem2D.instance, SystemPriority.LOW);
    }
    clearContacts (): void {
        this.physicsWorld.clearContacts();
    }
}

director.once(DirectorEvent.INIT, (): void => {
    if (!BUILD || !LOAD_BOX2D_MANUALLY || PhysicsSystem2D.PHYSICS_BOX2D_V3) {
        PhysicsSystem2D.constructAndRegister();
    }
});
director.once(DirectorEvent.RESET, (): void => {
    if (!BUILD || !LOAD_BOX2D_MANUALLY || PhysicsSystem2D.PHYSICS_BOX2D_V3) {
        PhysicsSystem2D.instance.clearContacts();
    }
});
