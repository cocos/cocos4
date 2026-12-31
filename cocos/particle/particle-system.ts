/*
 Copyright (c) 2020-2023 Xiamen Yaji Software Co., Ltd.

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

// eslint-disable-next-line max-len
import { ccclass, help, executeInEditMode, executionOrder, menu, tooltip, displayOrder, type, range, displayName, formerlySerializedAs, override, radian, serializable, visible } from 'cc.decorator';
import { EDITOR, EDITOR_NOT_IN_PREVIEW } from 'internal:constants';
import { Renderer } from '../misc/renderer';
import { ModelRenderer } from '../misc/model-renderer';
import { Material } from '../asset/assets/material';
import { Mat4, pseudoRandom, Quat, random, randomRangeInt, Vec2, Vec3, CCBoolean, CCFloat, bits, geometry, cclegacy, warn } from '../core';
import { RenderScene, scene } from '../render-scene';
import ColorOverLifetimeModule from './animator/color-overtime';
import CurveRange, { Mode } from './animator/curve-range';
import ForceOvertimeModule from './animator/force-overtime';
import { ParticleCollisionModule } from './animator/particle-collision';
import type { ParticlePhysics } from './animator/particle-collision-world';
import { ForceFieldModule } from './animator/force-field';
import GradientRange from './animator/gradient-range';
import LimitVelocityOvertimeModule from './animator/limit-velocity-overtime';
import RotationOvertimeModule from './animator/rotation-overtime';
import SizeOvertimeModule from './animator/size-overtime';
import TextureAnimationModule from './animator/texture-animation';
import VelocityOvertimeModule from './animator/velocity-overtime';
import Burst from './burst';
import { SubEmitter, SubEmitterEvent } from './sub-emitter';
import ShapeModule from './emitter/shape-module';
import { ParticleCollisionMode, ParticleCullingMode, ParticleSpace } from './enum';
import { isCurveTwoValues, particleEmitZAxis } from './particle-general-function';
import ParticleSystemRenderer from './renderer/particle-system-renderer-data';
import TrailModule from './renderer/trail';
import { ParticleSystemRendererBase } from './renderer/particle-system-renderer-base';
import type { IParticleModule, Particle } from './particle';
import { PARTICLE_MODULE_PROPERTY } from './particle';
import { TransformBit } from '../scene-graph/node-enum';
import { Camera } from '../render-scene/scene';
import { ParticleCuller } from './particle-culler';
import { NoiseModule } from './animator/noise-module';
import { director, DirectorEvent } from '../game/director';

const _emitDirection = new Vec3();
const _alignRotation = new Quat();
const _startRotation = new Quat();

const superMaterials = Object.getOwnPropertyDescriptor(Renderer.prototype, 'sharedMaterials')!;

/**
 * @en
 * Particle system component, which can make many effects such as smoke and fire.
 * Include some interesting modules and components such as Velocity Overtime, Force Overtime, Trail and Noise.
 * You can open these modules to see how the particles animate.
 * @zh
 * 粒子系统能够用来制作许多特效，例如 烟雾和火焰。
 * 包含一些有趣的模块，例如 速度模块，受力模块，拖尾模块和噪声模块。
 * 打开这些模块可以看到粒子如何进行变化。
 */
@ccclass('cc.ParticleSystem')
@help('i18n:cc.ParticleSystem')
@menu('Effects/ParticleSystem')
@executionOrder(99)
@executeInEditMode
export class ParticleSystem extends ModelRenderer {
    /**
     * @en Playback speed multiplier shared by all 3D particle systems. Multiplies each component's simulationSpeed.
     * @zh 所有 3D 粒子系统共用的播放倍率，与各组件的 simulationSpeed 相乘。设为 0 时暂停推进模拟。
     */
    public static globalTimeScale = 1.0;

    /** Matching nonempty names allow adjacent compatible CPU billboard emitters to share a draw. */
    @serializable
    @displayName('Draw Batch Group')
    public drawBatchGroup = '';

    /** Sets the playback multiplier shared by all 3D particle systems. */
    public static setGlobalTimeScale (scale: number): void {
        ParticleSystem.globalTimeScale = scale;
    }

    /**
     * @en Maximum particle capacity to generate.
     * @zh 粒子系统能生成的最大粒子数量。
     */
    @range([0, Number.POSITIVE_INFINITY, 1])
    @displayOrder(1)
    @tooltip('i18n:particle_system.capacity')
    public get capacity (): number {
        return this._capacity;
    }

    public set capacity (val: number) {
        this._capacity = Math.floor(val > 0 ? val : 0);
        if (this.processor && this.processor.model) {
            this.processor.model.setCapacity(this._capacity);
        }
    }

    /**
     * @en The initial color of the particle.
     * @zh 粒子初始颜色。
     */
    @type(GradientRange)
    @serializable
    @displayOrder(8)
    @tooltip('i18n:particle_system.startColor')
    public startColor = new GradientRange();

    /**
     * @en Scaling for particle size and simulation offsets. Local excludes ancestor scale; World includes it.
     * @zh 粒子尺寸和模拟偏移的缩放空间。Local 仅使用自身缩放，World 包含祖先节点缩放。
     */
    @type(ParticleSpace)
    @serializable
    @displayOrder(9)
    @tooltip('i18n:particle_system.scaleSpace')
    public scaleSpace = ParticleSpace.Local;

    /**
     * Simulation-to-world transform, retaining the emitter's world position and rotation.
     * @engineInternal
     */
    public getParticleWorldMatrix (out: Mat4): Mat4 {
        if (this.scaleSpace === ParticleSpace.Local) {
            return Mat4.fromRTS(out, this.node.worldRotation, this.node.worldPosition, this.node.scale);
        }
        return this.node.getWorldMatrix(out);
    }

    /**
     * @en Whether to modify particle size on XYZ axis.
     * @zh 是否需要修改粒子在三个轴上的大小。
     */
    @serializable
    @displayOrder(10)
    @tooltip('i18n:particle_system.startSize3D')
    public startSize3D = false;

    /**
     * @en The initial X size of the particle.
     * @zh 粒子初始x轴方向大小。
     */
    @formerlySerializedAs('startSize')
    @range([0, Number.POSITIVE_INFINITY])
    @type(CurveRange)
    @displayOrder(10)
    @tooltip('i18n:particle_system.startSizeX')
    public startSizeX = new CurveRange();

    /**
     * @en The initial Y size of the particle.
     * @zh 粒子初始y轴方向大小。
     */
    @type(CurveRange)
    @serializable
    @range([0, Number.POSITIVE_INFINITY])
    @displayOrder(10)
    @tooltip('i18n:particle_system.startSizeY')
    @visible(function (this: ParticleSystem): boolean { return this.startSize3D; }) // eslint-disable-line func-names, comma-dangle
    public startSizeY = new CurveRange();

    /**
     * @en The initial Z size of the particle.
     * @zh 粒子初始z轴方向大小。
     */
    @type(CurveRange)
    @serializable
    @range([0, Number.POSITIVE_INFINITY])
    @displayOrder(10)
    @tooltip('i18n:particle_system.startSizeZ')
    @visible(function (this: ParticleSystem): boolean { return this.startSize3D; }) // eslint-disable-line func-names, comma-dangle
    public startSizeZ = new CurveRange();

    /**
     * @en The initial velocity of the particle.
     * @zh 粒子初始速度。
     */
    @type(CurveRange)
    @serializable
    @displayOrder(11)
    @tooltip('i18n:particle_system.startSpeed')
    public startSpeed = new CurveRange();

    /**
     * @en Whether to modify particle rotation on XYZ axis.
     * @zh 是否需要修改粒子在三个轴上的旋转。
     */
    @serializable
    @displayOrder(12)
    @tooltip('i18n:particle_system.startRotation3D')
    public startRotation3D = false;

    /**
     * @en The initial rotation angle of the particle on X axis.
     * @zh 粒子初始x轴旋转角度。
     */
    @type(CurveRange)
    @serializable
    @radian
    @displayOrder(12)
    @tooltip('i18n:particle_system.startRotationX')
    @visible(function (this: ParticleSystem): boolean { return this.startRotation3D; }) // eslint-disable-line func-names, comma-dangle
    public startRotationX = new CurveRange();

    /**
     * @en The initial rotation angle of the particle on Y axis.
     * @zh 粒子初始y轴旋转角度。
     */
    @type(CurveRange)
    @serializable
    @radian
    @displayOrder(12)
    @tooltip('i18n:particle_system.startRotationY')
    @visible(function (this: ParticleSystem): boolean { return this.startRotation3D; }) // eslint-disable-line func-names, comma-dangle
    public startRotationY = new CurveRange();

    /**
     * @en The initial rotation angle of the particle on Z axis.
     * @zh 粒子初始z轴旋转角度。
     */
    @type(CurveRange)
    @formerlySerializedAs('startRotation')
    @radian
    @displayOrder(12)
    @tooltip('i18n:particle_system.startRotationZ')
    public startRotationZ = new CurveRange();

    /**
     * @en The time delay to start emission after the particle system starts running.
     * @zh 粒子系统开始运行后，延迟粒子发射的时间。
     */
    @type(CurveRange)
    @serializable
    @range([0, Number.POSITIVE_INFINITY])
    @displayOrder(6)
    @tooltip('i18n:particle_system.startDelay')
    public startDelay = new CurveRange();

    /**
     * @en Particle life time.
     * @zh 粒子生命周期。
     */
    @type(CurveRange)
    @serializable
    @range([0, Number.POSITIVE_INFINITY])
    @displayOrder(7)
    @tooltip('i18n:particle_system.startLifetime')
    public startLifetime = new CurveRange();

    /**
     * @en Particle system emitter duration time.
     * @zh 粒子系统发射器运行时间。
     */
    @serializable
    @displayOrder(0)
    @tooltip('i18n:particle_system.duration')
    public duration = 5.0;

    /**
     * @en Whether the particle system is looping.
     * @zh 粒子系统是否循环播放。
     */
    @serializable
    @displayOrder(2)
    @tooltip('i18n:particle_system.loop')
    public loop = true;

    /**
     * @en Play one round before start this particle system.
     * @zh 选中之后，粒子系统会以已播放完一轮之后的状态开始播放（仅当循环播放启用时有效）。
     */
    @displayOrder(3)
    @tooltip('i18n:particle_system.prewarm')
    get prewarm (): boolean {
        return this._prewarm;
    }

    set prewarm (val) {
        if (val === true && this.loop === false) {
            // console.warn('prewarm only works if loop is also enabled.');
        }
        this._prewarm = val;
    }

    /**
     * @en The simulation space of the particle system, it could be world, local or custom.
     * @zh 选择粒子系统所在的坐标系[[Space]]。<br>
     */
    @type(ParticleSpace)
    @serializable
    @displayOrder(4)
    @tooltip('i18n:particle_system.simulationSpace')
    get simulationSpace (): number {
        return this._simulationSpace;
    }

    set simulationSpace (val) {
        if (val !== this._simulationSpace) {
            this._simulationSpace = val;
            if (this.processor) {
                this.processor.updateMaterialParams();
                this.processor.updateTrailMaterial();
            }
        }
    }

    /**
     * @en The simulation speed of the particle system.
     * @zh 控制整个粒子系统的更新速度。
     */
    @serializable
    @displayOrder(5)
    @tooltip('i18n:particle_system.simulationSpeed')
    public simulationSpeed = 1.0;

    /** Sets this component's playback multiplier relative to the global time scale. */
    public setTimeScale (scale: number): void {
        this.simulationSpeed = scale;
    }

    /**
     * @en Automatically start playing after particle system initialized.
     * @zh 粒子系统加载后是否自动开始播放。
     */
    @serializable
    @displayOrder(2)
    @tooltip('i18n:particle_system.playOnAwake')
    public playOnAwake = true;

    /**
     * @en The gravity of the particle system.
     * @zh 粒子受重力影响的重力系数。
     */
    @type(CurveRange)
    @serializable
    @displayOrder(13)
    @tooltip('i18n:particle_system.gravityModifier')
    public gravityModifier = new CurveRange();

    // emission module
    /**
     * @en The value curve of emission rate over time.
     * @zh 随时间推移发射的粒子数的变化曲线。
     */
    @type(CurveRange)
    @serializable
    @range([0, Number.POSITIVE_INFINITY])
    @displayOrder(14)
    @tooltip('i18n:particle_system.rateOverTime')
    public rateOverTime = new CurveRange();

    /**
     * @en The value curve of emission rate over distance.
     * @zh 每移动单位距离发射的粒子数的变化曲线。
     */
    @type(CurveRange)
    @serializable
    @range([0, Number.POSITIVE_INFINITY])
    @displayOrder(15)
    @tooltip('i18n:particle_system.rateOverDistance')
    public rateOverDistance = new CurveRange();

    /**
     * @en Burst triggers of the particle system.
     * @zh 设定在指定时间发射指定数量的粒子的 burst 的数量。
     */
    @type([Burst])
    @serializable
    @displayOrder(16)
    @tooltip('i18n:particle_system.bursts')
    public bursts: Burst[] = [];

    /**
     * @en Enable particle culling switch. Open it to enable particle culling.
     * If enabled will generate emitter bounding box and emitters outside the frustum will be culled.
     * @zh 粒子剔除开关，如果打开将会生成一个发射器包围盒，包围盒在相机外发射器将被剔除。
     */
    @type(CCBoolean)
    @displayOrder(27)
    @tooltip('i18n:particle_system.renderCulling')
    set renderCulling (value: boolean) {
        this._renderCulling = value;
        if (value) {
            if (!this._boundingBox) {
                this._boundingBox = new geometry.AABB();
                this._calculateBounding(false);
            }
        }
    }

    get renderCulling (): boolean {
        return this._renderCulling;
    }

    @serializable
    private _renderCulling = false;

    /**
     * @en Particle culling mode option. Includes pause, pause and catchup, always simulate.
     * @zh 粒子剔除模式选择。包括暂停模拟，暂停以后快进继续以及不间断模拟。
     */
    @type(ParticleCullingMode)
    @displayOrder(17)
    @tooltip('i18n:particle_system.cullingMode')
    get cullingMode (): number {
        return this._cullingMode;
    }

    set cullingMode (value: number) {
        this._cullingMode = value;
    }

    @serializable
    _cullingMode = ParticleCullingMode.Pause;

    /**
     * @en Emitter culling mode.
     * @zh 发射器的各种剔除模式。
     */
    public static CullingMode = ParticleCullingMode;

    /**
     * @en Particle bounding box half width.
     * @zh 粒子包围盒半宽。
     */
    @type(CCFloat)
    @displayOrder(17)
    @tooltip('i18n:particle_system.aabbHalfX')
    get aabbHalfX (): number {
        return this._boundingBox?.halfExtents.x ?? this._aabbHalfX;
    }

    set aabbHalfX (value: number) {
        if (this._aabbHalfX === value) return;
        this._aabbHalfX = value;
        this._setBoundingExtent('x', value);
    }

    // Store only authored extents. Zero keeps an axis automatic across cloning and reloads.
    @serializable
    private _aabbHalfX = 0;

    /**
     * @en Particle bounding box half height.
     * @zh 粒子包围盒半高。
     */
    @type(CCFloat)
    @displayOrder(17)
    @tooltip('i18n:particle_system.aabbHalfY')
    get aabbHalfY (): number {
        return this._boundingBox?.halfExtents.y ?? this._aabbHalfY;
    }

    set aabbHalfY (value: number) {
        if (this._aabbHalfY === value) return;
        this._aabbHalfY = value;
        this._setBoundingExtent('y', value);
    }

    @serializable
    private _aabbHalfY = 0;

    /**
     * @en Particle bounding box half depth.
     * @zh 粒子包围盒半深。
     */
    @type(CCFloat)
    @displayOrder(17)
    @tooltip('i18n:particle_system.aabbHalfZ')
    get aabbHalfZ (): number {
        return this._boundingBox?.halfExtents.z ?? this._aabbHalfZ;
    }

    set aabbHalfZ (value: number) {
        if (this._aabbHalfZ === value) return;
        this._aabbHalfZ = value;
        this._setBoundingExtent('z', value);
    }

    @serializable
    private _aabbHalfZ = 0;

    /**
     * @en Culling module data before serialize.
     * @zh 序列化之前剔除不需要的模块数据。
     */
    @displayOrder(28)
    @tooltip('i18n:particle_system.dataCulling')
    get dataCulling (): boolean {
        return this._dataCulling;
    }

    set dataCulling (value: boolean) {
        this._dataCulling = value;
    }

    @serializable
    @formerlySerializedAs('enableCulling')
    private _dataCulling = false;

    @override
    @visible(false)
    @serializable
    @displayName('Materials')
    get sharedMaterials (): any {
        // if we don't create an array copy, the editor will modify the original array directly.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-return
        return superMaterials.get!.call(this);
    }

    set sharedMaterials (val) {
        // TODO: can we assert that superMaterials.set is defined ?
        superMaterials.set!.call(this, val);
    }

    /** @en CPU particle collisions with planes or world colliders. @zh CPU 粒子与平面或场景碰撞体的碰撞。 */
    @serializable
    @type(ParticleCollisionModule)
    @displayName('Collision')
    @tooltip('i18n:particle_system.collisionModule')
    @visible(function isCollisionVisible (this: ParticleSystem) { return !this.renderer.useGPU; })
    public collisionModule = new ParticleCollisionModule();

    /** @engineInternal Look up only the selected optional physics backend. */
    public getCollisionPhysics (): ParticlePhysics | undefined {
        if (!this.collisionModule.useColliders) return undefined;
        const id = this.collisionModule.mode === ParticleCollisionMode.Mode2D ? 'PHYSICS_2D' : 'PHYSICS';
        return director.getSystem(id) as ParticlePhysics | undefined;
    }

    // color over lifetime module
    @type(ColorOverLifetimeModule)
    _colorOverLifetimeModule: ColorOverLifetimeModule | null = null;
    /**
     * @en The module controlling particle's color over life time.
     * @zh 颜色控制模块。
     */
    @type(ColorOverLifetimeModule)
    @displayOrder(23)
    @tooltip('i18n:particle_system.colorOverLifetimeModule')
    public get colorOverLifetimeModule (): ColorOverLifetimeModule | null {
        if (EDITOR_NOT_IN_PREVIEW) {
            if (!this._colorOverLifetimeModule) {
                this._colorOverLifetimeModule = new ColorOverLifetimeModule();
                this._colorOverLifetimeModule.bindTarget(this.processor);
            }
        }
        return this._colorOverLifetimeModule;
    }

    public set colorOverLifetimeModule (val) {
        if (!val) return;
        this._colorOverLifetimeModule = val;
    }

    // shape module
    @type(ShapeModule)
    _shapeModule: ShapeModule | null = null;
    /**
     * @en The module controlling emitter's shape.
     * @zh 粒子发射器模块。
     */
    @type(ShapeModule)
    @displayOrder(17)
    @tooltip('i18n:particle_system.shapeModule')
    public get shapeModule (): ShapeModule | null {
        if (EDITOR_NOT_IN_PREVIEW) {
            if (!this._shapeModule) {
                this._shapeModule = new ShapeModule();
                this._shapeModule.onInit(this);
            }
        }
        return this._shapeModule;
    }

    public set shapeModule (val) {
        if (!val) return;
        this._shapeModule = val;
    }

    // size over lifetime module
    @type(SizeOvertimeModule)
    _sizeOvertimeModule: SizeOvertimeModule | null = null;
    /**
     * @en The module controlling particle's size over time.
     * @zh 粒子大小模块。
     */
    @type(SizeOvertimeModule)
    @displayOrder(21)
    @tooltip('i18n:particle_system.sizeOvertimeModule')
    public get sizeOvertimeModule (): SizeOvertimeModule | null {
        if (EDITOR_NOT_IN_PREVIEW) {
            if (!this._sizeOvertimeModule) {
                this._sizeOvertimeModule = new SizeOvertimeModule();
                this._sizeOvertimeModule.bindTarget(this.processor);
            }
        }
        return this._sizeOvertimeModule;
    }

    public set sizeOvertimeModule (val) {
        if (!val) return;
        this._sizeOvertimeModule = val;
    }

    // velocity overtime module
    @type(VelocityOvertimeModule)
    _velocityOvertimeModule: VelocityOvertimeModule | null = null;
    /**
     * @en The module controlling particle's velocity over time.
     * @zh 粒子速度模块。
     */
    @type(VelocityOvertimeModule)
    @displayOrder(18)
    @tooltip('i18n:particle_system.velocityOvertimeModule')
    public get velocityOvertimeModule (): VelocityOvertimeModule | null {
        if (EDITOR_NOT_IN_PREVIEW) {
            if (!this._velocityOvertimeModule) {
                this._velocityOvertimeModule = new VelocityOvertimeModule();
                this._velocityOvertimeModule.bindTarget(this.processor);
            }
        }
        return this._velocityOvertimeModule;
    }

    public set velocityOvertimeModule (val) {
        if (!val) return;
        this._velocityOvertimeModule = val;
    }

    // force overTime module
    @type(ForceOvertimeModule)
    _forceOvertimeModule: ForceOvertimeModule | null = null;
    /**
     * @en The module controlling the force applied to particles over time.
     * @zh 粒子加速度模块。
     */
    @type(ForceOvertimeModule)
    @displayOrder(19)
    @tooltip('i18n:particle_system.forceOvertimeModule')
    public get forceOvertimeModule (): ForceOvertimeModule | null {
        if (EDITOR_NOT_IN_PREVIEW) {
            if (!this._forceOvertimeModule) {
                this._forceOvertimeModule = new ForceOvertimeModule();
                this._forceOvertimeModule.bindTarget(this.processor);
            }
        }
        return this._forceOvertimeModule;
    }

    public set forceOvertimeModule (val) {
        if (!val) return;
        this._forceOvertimeModule = val;
    }

    // limit velocity overtime module
    @type(LimitVelocityOvertimeModule)
    _limitVelocityOvertimeModule: LimitVelocityOvertimeModule | null = null;

    /**
     * @en The module which limits the velocity applied to particles over time, only supported in CPU particle system.
     * @zh 粒子限制速度模块（只支持 CPU 粒子）。
     */
    @type(LimitVelocityOvertimeModule)
    @displayOrder(20)
    @tooltip('i18n:particle_system.limitVelocityOvertimeModule')
    public get limitVelocityOvertimeModule (): LimitVelocityOvertimeModule | null {
        if (EDITOR_NOT_IN_PREVIEW) {
            if (!this._limitVelocityOvertimeModule) {
                this._limitVelocityOvertimeModule = new LimitVelocityOvertimeModule();
                this._limitVelocityOvertimeModule.bindTarget(this.processor);
            }
        }
        return this._limitVelocityOvertimeModule;
    }

    public set limitVelocityOvertimeModule (value: LimitVelocityOvertimeModule | null) {
        const previous = this._limitVelocityOvertimeModule;
        if (previous === value) return;
        this._limitVelocityOvertimeModule = value;
        this._replaceMotionModule(previous, value);
    }

    // rotation overtime module
    @type(RotationOvertimeModule)
    _rotationOvertimeModule: RotationOvertimeModule | null = null;
    /**
     * @en The module controlling the rotation of particles over time.
     * @zh 粒子旋转模块。
     */
    @type(RotationOvertimeModule)
    @displayOrder(22)
    @tooltip('i18n:particle_system.rotationOvertimeModule')
    public get rotationOvertimeModule (): RotationOvertimeModule | null {
        if (EDITOR_NOT_IN_PREVIEW) {
            if (!this._rotationOvertimeModule) {
                this._rotationOvertimeModule = new RotationOvertimeModule();
                this._rotationOvertimeModule.bindTarget(this.processor);
            }
        }
        return this._rotationOvertimeModule;
    }

    public set rotationOvertimeModule (val) {
        if (!val) return;
        this._rotationOvertimeModule = val;
    }

    // texture animation module
    @type(TextureAnimationModule)
    _textureAnimationModule: TextureAnimationModule | null = null;
    /**
     * @en The module controlling the texture animation of particles.
     * @zh 贴图动画模块。
     */
    @type(TextureAnimationModule)
    @displayOrder(24)
    @tooltip('i18n:particle_system.textureAnimationModule')
    public get textureAnimationModule (): TextureAnimationModule | null {
        if (EDITOR_NOT_IN_PREVIEW) {
            if (!this._textureAnimationModule) {
                this._textureAnimationModule = new TextureAnimationModule();
                this._textureAnimationModule.bindTarget(this.processor);
            }
        }
        return this._textureAnimationModule;
    }

    public set textureAnimationModule (val) {
        if (!val) return;
        this._textureAnimationModule = val;
    }

    @type(ForceFieldModule)
    @serializable
    public _forceFieldModule: ForceFieldModule | null = null;

    /** Spatial forces, supported only by the CPU particle renderer. */
    @type(ForceFieldModule)
    @displayOrder(24)
    @visible(function isForceFieldVisible (this: ParticleSystem) { return !this.renderer.useGPU; })
    @tooltip('i18n:particle_system.forceFieldModule')
    public get forceFieldModule (): ForceFieldModule | null {
        if (EDITOR && !this._forceFieldModule) {
            this._forceFieldModule = new ForceFieldModule();
            this._forceFieldModule.bindTarget(this.processor);
        }
        return this._forceFieldModule;
    }

    public set forceFieldModule (value: ForceFieldModule | null) {
        const previous = this._forceFieldModule;
        if (!value || value === previous) return;
        this._forceFieldModule = value;
        this._replaceMotionModule(previous, value);
    }

    private _replaceMotionModule (previous: IParticleModule | null, value: IParticleModule | null): void {
        if (previous) previous.target = null;
        value?.bindTarget(this.processor);
        // The processor indexes modules by name. Replacing an enabled module in
        // one pass also avoids sampling the bounds twice.
        if (value?.enable) this.processor?.enableModule(value.name, true, value);
        else if (previous?.enable) this.processor?.enableModule(previous.name, false, previous);
    }

    // noise module
    /**
     * @en Noise module which can add some interesting effects.
     * @zh 噪声模块能够增加许多有趣的特效。
     */
    @type(NoiseModule)
    private _noiseModule: NoiseModule | null = null;
    /**
     * @en The module controlling noise map applied to the particles, only supported in CPU particle system.
     * @zh 噪声动画模块，仅支持 CPU 粒子。
     */
    @type(NoiseModule)
    @displayOrder(24)
    @tooltip('i18n:particle_system.noiseModule')
    public get noiseModule (): NoiseModule | null {
        if (EDITOR) {
            if (!this._noiseModule) {
                this._noiseModule = new NoiseModule();
                this._noiseModule.bindTarget(this.processor);
            }
        }
        return this._noiseModule;
    }

    public set noiseModule (val) {
        if (!val) return;
        this._noiseModule = val;
    }

    // trail module
    @type(TrailModule)
    _trailModule: TrailModule | null = null;
    /**
     * @en The module controlling the trail module.
     * @zh 粒子轨迹模块。
     */
    @type(TrailModule)
    @displayOrder(25)
    @tooltip('i18n:particle_system.trailModule')
    public get trailModule (): TrailModule | null {
        if (EDITOR_NOT_IN_PREVIEW) {
            if (!this._trailModule) {
                this._trailModule = new TrailModule();
            }
        }
        return this._trailModule;
    }

    public set trailModule (val) {
        if (!val || val === this._trailModule) return;
        this._trailModule?.onDisable();
        this._trailModule = val;
        this._syncTrailModule();
    }

    private _syncTrailModule (): void {
        const trail = this._trailModule;
        if (!this.processor || !trail?.enable) return;
        if (this.renderer.useGPU) {
            trail._detachFromScene();
            return;
        }
        if (!trail.inited) trail.onInit(this);
        trail._initModel();
        trail._attachToScene();
    }

    /** @engineInternal */
    public _getTrailRenderScene (trail: TrailModule): RenderScene | null {
        if (trail !== this._trailModule || !this.enabledInHierarchy || this._isCulled
            || !this.processor || this.renderer.useGPU) return null;
        return this._getRenderScene();
    }

    // particle system renderer
    /**
     * @en Particle system renderer (CPU or GPU).
     * @zh 粒子系统渲染器（CPU 还是 GPU）。
     */
    @type(ParticleSystemRenderer)
    @serializable
    @displayOrder(26)
    @tooltip('i18n:particle_system.renderer')
    public renderer: ParticleSystemRenderer = new ParticleSystemRenderer();

    /**
     * @ignore
     */
    private declare _isPlaying: boolean;
    private declare _isPaused: boolean;
    private declare _isStopped: boolean;
    private declare _isEmitting: boolean;
    private declare _needToRestart: boolean;
    private declare _needRefresh: boolean;

    private declare _time: number;  // playback position in seconds.
    private declare _emitRateTimeCounter: number;
    private declare _emitRateDistanceCounter: number;
    private declare _oldWPos: Vec3;
    private declare _curWPos: Vec3;

    private declare _boundingBox: geometry.AABB | null;
    private declare _culler: ParticleCuller | null;
    private declare _oldPos: Vec3 | null;
    private declare _curPos: Vec3 | null;
    private declare _isCulled: boolean;
    private declare _isSimulating: boolean;

    private declare _customData1: Vec2;
    private declare _customData2: Vec2;

    @type([SubEmitter])
    @serializable
    @visible(function isSubEmittersVisible (this: ParticleSystem) { return !this.renderer.useGPU; })
    public subEmitters: SubEmitter[] = [];

    private readonly _emitMatrix = new Mat4();
    private readonly _emitRotation = new Quat();
    private readonly _eventMatrix = new Mat4();
    private readonly _eventOrigin = new Vec3();
    private readonly _eventOffset = new Vec3();
    private _dispatchingSubEmitters = false;

    private declare _needAttach: boolean;

    @serializable
    private _prewarm = false;

    @serializable
    private _capacity = 100;

    @serializable
    private _simulationSpace = ParticleSpace.Local;

    /**
     * @en Particle update processor (update every particle).
     * @zh 粒子更新器（负责更新每个粒子）。
     */
    public processor: ParticleSystemRendererBase = null!;

    constructor () {
        super();

        const self = this;

        self.rateOverTime.constant = 10;
        self.startLifetime.constant = 5;
        self.startSizeX.constant = 1;
        self.startSpeed.constant = 5;

        // internal status
        self._isPlaying = false;
        self._isPaused = false;
        self._isStopped = true;
        self._isEmitting = false;
        self._needToRestart = false;
        self._needRefresh = true;
        self._needAttach = false;

        self._time = 0.0;  // playback position in seconds.
        self._emitRateTimeCounter = 0.0;
        self._emitRateDistanceCounter = 0.0;
        self._oldWPos = new Vec3();
        self._curWPos = new Vec3();

        self._boundingBox = null;
        self._culler = null;
        self._oldPos = null;
        self._curPos = null;
        self._isCulled = false;
        self._isSimulating = true;

        self._customData1 = new Vec2();
        self._customData2 = new Vec2();
    }

    public onFocusInEditor (): void {
        this.renderer.create(this);
    }

    public onLoad (): void {
        // HACK, TODO
        this.renderer.onInit(this);
        if (this._shapeModule) this._shapeModule.onInit(this);
        this._onProcessorChanged();
        this._resetPosition();

        // this._system.add(this);
    }

    /**
     * @deprecated since v3.5.0, this is an engine private interface that will be removed in the future.
     */
    public _onMaterialModified (index: number, material: Material): void {
        if (this.processor !== null) {
            this.processor.onMaterialModified(index, material);
        }
    }

    /**
     * @deprecated since v3.5.0, this is an engine private interface that will be removed in the future.
     */
    public override _onRebuildPSO (index: number, material: Material): void {
        this.processor.onRebuildPSO(index, material);
    }

    /**
     * @deprecated since v3.5.0, this is an engine private interface that will be removed in the future.
     */
    public _collectModels (): scene.Model[] {
        this._models.length = 0;
        this._models.push(this.processor.model!);
        if (this._trailModule?.enable && !this.renderer.useGPU && this._trailModule.getModel()) {
            this._models.push(this._trailModule.getModel()!);
        }
        return this._models;
    }

    protected _attachToScene (): void {
        this.processor.attachToScene();
        if (this._trailModule?.enable && !this.renderer.useGPU) {
            this._trailModule._attachToScene();
        }
    }

    /**
     * @engineInternal
     * @mangle
     */
    public _detachFromScene (): void {
        this.processor.detachFromScene();
        if (this._trailModule && this._trailModule.enable) {
            this._trailModule._detachFromScene();
        }
        if (this._boundingBox) {
            this._boundingBox = null;
        }
        if (this._culler) {
            this._culler.clear();
            this._culler.destroy();
            this._culler = null;
        }
    }

    /**
     * @engineInternal
     * @mangle
     */
    public _onProcessorChanged (): void {
        this._syncTrailModule();
        if (this._colorOverLifetimeModule) this._colorOverLifetimeModule.bindTarget(this.processor);
        if (this._sizeOvertimeModule) this._sizeOvertimeModule.bindTarget(this.processor);
        if (this._rotationOvertimeModule) this._rotationOvertimeModule.bindTarget(this.processor);
        if (this._forceOvertimeModule) this._forceOvertimeModule.bindTarget(this.processor);
        if (this._limitVelocityOvertimeModule) this._limitVelocityOvertimeModule.bindTarget(this.processor);
        if (this._velocityOvertimeModule) this._velocityOvertimeModule.bindTarget(this.processor);
        if (this._textureAnimationModule) this._textureAnimationModule.bindTarget(this.processor);
        if (this._noiseModule) this._noiseModule.bindTarget(this.processor);
        if (this._forceFieldModule) this._forceFieldModule.bindTarget(this.processor);
        // The GPU ignores CPU-only modules, so its trajectory can differ from the CPU's.
        if (this.renderCulling) this._calculateBounding(false);
    }

    // TODO: Fast forward current particle system by simulating particles over given period of time, then pause it.
    // simulate(time, withChildren, restart, fixedTimeStep) {

    // }

    /**
     * @en Play particle system.
     * @zh 播放粒子效果。
     */
    public play (): void {
        if (this._needToRestart) {
            this.reset();
            this._needToRestart = false;
        }

        if (this._isPaused) {
            this._isPaused = false;
        }
        if (this._isStopped) {
            this._isStopped = false;
        }

        this._isPlaying = true;
        this._isEmitting = true;

        this._resetPosition();

        // prewarm
        if (this._prewarm) {
            this._prewarmSystem();
        }

        if (this._trailModule) {
            this._trailModule.play();
        }

        if (this.processor) {
            const model = this.processor.getModel();
            if (model) {
                model.enabled = this.enabledInHierarchy;
            }
        }
    }

    /**
     * @en Pause particle system.
     * @zh 暂停播放粒子效果。
     */
    public pause (): void {
        if (this._isStopped) {
            warn('pause(): particle system is already stopped.');
            return;
        }
        if (this._isPlaying) {
            this._isPlaying = false;
        }

        this._isPaused = true;
    }

    /**
     * @zh 停止发射粒子。
     * @en Stop emitting particles.
     */
    public stopEmitting (): void {
        this._isEmitting = false;
        this._needToRestart = true;
    }

    /**
     * @en Stop particle system.
     * @zh 停止播放粒子。
     */
    public stop (): void {
        if (this._isPlaying || this._isPaused) {
            this.clear();
        }
        if (this._isPlaying) {
            this._isPlaying = false;
        }
        if (this._isPaused) {
            this._isPaused = false;
        }
        if (this._isEmitting) {
            this._isEmitting = false;
        }

        this._isStopped = true;

        // if stop emit modify the refresh flag to true
        this._needRefresh = true;

        this.reset();
    }

    private reset (): void {
        this._time = 0.0;
        this._emitRateTimeCounter = 0.0;
        this._emitRateDistanceCounter = 0.0;
        this._resetPosition();

        this.bursts.forEach((burst) => {
            burst.reset();
        });
    }

    /**
     * @en remove all particles from current particle system.
     * @zh 将所有粒子从粒子系统中清除。
     */
    public clear (): void {
        if (this.enabledInHierarchy) {
            this.processor.clear();
            if (this._trailModule) this._trailModule.clear();
        }
        this._calculateBounding(false);
    }

    /**
     * @en Get current particle capacity.
     * @zh 获取当前粒子数量。
     */
    public getParticleCount (): number {
        if (this.processor) {
            return this.processor.getParticleCount();
        } else {
            return 0;
        }
    }

    /**
     * @ignore
     */
    public setCustomData1 (x: number, y: number): void {
        Vec2.set(this._customData1, x, y);
    }

    /**
     * @ignore
     */
    public setCustomData2 (x: number, y: number): void {
        Vec2.set(this._customData2, x, y);
    }

    protected onDestroy (): void {
        this.stop();
        if (this.processor.getModel()?.scene) {
            this.processor.detachFromScene();
            if (this._trailModule && this._trailModule.enable) {
                this._trailModule._detachFromScene();
            }
        }
        director.off(DirectorEvent.BEFORE_DRAW, this._updateRenderTransform, this);
        director.off(DirectorEvent.BEFORE_COMMIT, this.beforeRender, this);
        // this._system.remove(this);
        this.processor.onDestroy();
        if (this._trailModule) this._trailModule.destroy();
        if (this._culler) {
            this._culler.clear();
            this._culler.destroy();
            this._culler = null;
        }
    }

    protected onEnable (): void {
        super.onEnable();
        director.on(DirectorEvent.BEFORE_DRAW, this._updateRenderTransform, this);
        director.on(DirectorEvent.BEFORE_COMMIT, this.beforeRender, this);
        if (this.playOnAwake && !EDITOR_NOT_IN_PREVIEW) {
            this.play();
        }
        this.processor.onEnable();
        if (this._trailModule?.enable && !this.renderer.useGPU) this._trailModule.onEnable();
    }
    protected onDisable (): void {
        director.off(DirectorEvent.BEFORE_DRAW, this._updateRenderTransform, this);
        director.off(DirectorEvent.BEFORE_COMMIT, this.beforeRender, this);
        this.processor.onDisable();
        if (this._trailModule) this._trailModule.onDisable();
        if (this._boundingBox) {
            this._boundingBox = null;
        }
        this._oldPos = null;
        if (this._culler) {
            this._culler.clear();
            this._culler.destroy();
            this._culler = null;
        }
    }

    private _setBoundingExtent (axis: 'x' | 'y' | 'z', value: number): void {
        if (!this._boundingBox || !this._culler) return;
        if (value === 0) {
            this._calculateBounding(false);
            return;
        }
        this._boundingBox.halfExtents[axis] = value;
        this._culler.setBoundingBoxSize(this._boundingBox.halfExtents);
    }

    /** @engineInternal */
    public _calculateBounding (forceRefresh: boolean): void {
        const self = this;
        if (self._boundingBox) {
            if (!self._culler) {
                self._culler = new ParticleCuller(self);
            }
            self._culler.calculatePositions();
            geometry.AABB.fromPoints(self._boundingBox, self._culler.minPos, self._culler.maxPos);
            if (forceRefresh) {
                // The inspector's Reset Bounds action returns all axes to automatic.
                self._aabbHalfX = self._aabbHalfY = self._aabbHalfZ = 0;
            } else {
                const extent = self._boundingBox.halfExtents;
                if (self._aabbHalfX) extent.x = self._aabbHalfX;
                if (self._aabbHalfY) extent.y = self._aabbHalfY;
                if (self._aabbHalfZ) extent.z = self._aabbHalfZ;
                self._culler.setBoundingBoxSize(extent);
            }
            // Resampling already includes the emitter's current world position.
            if (self._oldPos) self.node.getWorldPosition(self._oldPos);
            self._culler.clear();
        }
    }

    protected update (dt: number): void {
        const self = this;
        const thisProcessor = self.processor;
        const thisTrailModule = self.trailModule;
        const scaledDeltaTime = dt * self.simulationSpeed * ParticleSystem.globalTimeScale;

        if (!self.renderCulling) {
            if (self._isCulled) {
                self._isCulled = false;
                self._attachToScene();
            }
            if (self._boundingBox) {
                self._boundingBox = null;
            }
            if (self._culler) {
                self._culler.clear();
                self._culler.destroy();
                self._culler = null;
            }
            self._isSimulating = true;
        } else {
            if (!self._boundingBox) {
                self._boundingBox = new geometry.AABB();
                self._calculateBounding(false);
            }

            if (!self._curPos) {
                self._curPos = new Vec3();
            }
            self.node.getWorldPosition(self._curPos);
            if (!self._oldPos) {
                self._oldPos = new Vec3();
                self._oldPos.set(self._curPos);
            }
            const thisCurPos = self._curPos;
            const thisOldPos = self._oldPos;

            if (!thisCurPos.equals(thisOldPos) && self._boundingBox && self._culler) {
                const dx = thisCurPos.x - thisOldPos.x;
                const dy = thisCurPos.y - thisOldPos.y;
                const dz = thisCurPos.z - thisOldPos.z;
                const center = self._boundingBox.center;
                center.x += dx;
                center.y += dy;
                center.z += dz;
                self._culler.setBoundingBoxCenter(center.x, center.y, center.z);
                thisOldPos.set(thisCurPos);
            }

            const renderScene = self.node.scene.renderScene;
            const cameraLst: Camera[] | undefined = renderScene ? renderScene.cameras : undefined;
            let culled = true;
            if (cameraLst !== undefined && self._boundingBox) {
                const bounds = thisProcessor.getCullingBounds(self._boundingBox);
                for (let i = 0; i < cameraLst.length; ++i) {
                    const camera: Camera = cameraLst[i];
                    const visibility = camera.visibility;
                    if ((visibility & self.node.layer) === self.node.layer) {
                        if (EDITOR_NOT_IN_PREVIEW) {
                            if (camera.name === 'Editor Camera' && geometry.intersect.aabbFrustum(bounds, camera.frustum)) {
                                culled = false;
                                break;
                            }
                        } else if (geometry.intersect.aabbFrustum(bounds, camera.frustum)) {
                            culled = false;
                            break;
                        }
                    }
                }
            }
            if (culled) {
                if (self._cullingMode !== ParticleCullingMode.AlwaysSimulate) {
                    self._isSimulating = false;
                }
                if (!self._isCulled) {
                    thisProcessor.detachFromScene();
                    self._isCulled = true;
                }
                if (thisTrailModule && thisTrailModule.enable) {
                    thisTrailModule._detachFromScene();
                }
                if (self._cullingMode === ParticleCullingMode.PauseAndCatchup) {
                    self._time += scaledDeltaTime;
                }
                if (self._cullingMode !== ParticleCullingMode.AlwaysSimulate) {
                    return;
                }
            } else {
                if (self._isCulled) {
                    self._isCulled = false;
                    self._attachToScene();
                }
                if (!self._isSimulating) {
                    self._isSimulating = true;
                }
            }

            if (!self._isSimulating) {
                return;
            }
        }

        if (thisTrailModule?.enable && !thisTrailModule.inited && !self.renderer.useGPU) {
            self._syncTrailModule();
        }

        if (self._isPlaying && ParticleSystem.globalTimeScale !== 0) {
            self._time += scaledDeltaTime;

            // Execute emission
            self._emit(scaledDeltaTime);

            // simulation, update particles.
            if (thisProcessor.updateParticles(scaledDeltaTime) === 0 && !self._isEmitting) {
                self.stop();
            }
        } else {
            const mat: Material | null = self.getMaterialInstance(0) || thisProcessor.getDefaultMaterial();
            const pass = mat!.passes[0];
            thisProcessor.updateRotation(pass);
            thisProcessor.updateScale(pass);
        }

        if (self._needAttach) { // Check whether this particle model should be reattached
            if (self.getParticleCount() > 0) {
                if (!self._isCulled) {
                    if (!thisProcessor.getModel()?.scene) {
                        thisProcessor.attachToScene();
                    }
                    if (thisTrailModule?.enable && !self.renderer.useGPU && !thisTrailModule.getModel()?.scene) {
                        thisTrailModule._attachToScene();
                    }
                    self._needAttach = false;
                }
            }
        }
    }

    private _updateRenderTransform (): void {
        // Animation and lateUpdate have finished, and the scene has yet to upload material uniforms.
        this.processor.updateWorldTransform();
    }

    protected beforeRender (): void {
        const self = this;
        const thisProcessor = self.processor;
        const thisTrailModule = self.trailModule;
        if (self.getParticleCount() <= 0) {
            if (thisProcessor.getModel()?.scene) {
                thisProcessor.detachFromScene();
                if (thisTrailModule && thisTrailModule.enable) {
                    thisTrailModule._detachFromScene();
                }
                self._needAttach = false;
            }
        } else if (!thisProcessor.getModel()?.scene) {
            self._needAttach = true;
        }

        if (self._isPlaying) {
            thisProcessor.updateRenderData();
            thisProcessor.beforeRender();
        }
        if ((self._isPlaying || self._isPaused) && thisTrailModule?.enable) {
            thisTrailModule.beforeRender();
        }
    }

    protected _onVisibilityChange (val: number): void {
        if (this.processor.model) {
            this.processor.model.visFlags = val;
        }
    }

    /**
     * @engineInternal
     * emit is used in burst.ts, so it should be public and marked as engine internal.
     */
    public emit (count: number, dt: number, worldOrigin?: Vec3): void {
        const self = this;
        const node = self.node;
        const loopDelta = (self._time % self.duration) / self.duration; // loop delta value

        // refresh particle node position to update emit position
        if (self._needRefresh) {
            // this.node.setPosition(this.node.getPosition());
            node.invalidateChildren(TransformBit.POSITION);

            self._needRefresh = false;
        }

        if (self._simulationSpace === ParticleSpace.World) {
            self.getParticleWorldMatrix(self._emitMatrix);
            node.getWorldRotation(self._emitRotation);
            if (worldOrigin) {
                self._emitMatrix.m12 = worldOrigin.x;
                self._emitMatrix.m13 = worldOrigin.y;
                self._emitMatrix.m14 = worldOrigin.z;
            }
        } else if (worldOrigin) {
            self.getParticleWorldMatrix(self._emitMatrix);
            Mat4.invert(self._emitMatrix, self._emitMatrix);
            Vec3.transformMat4(self._eventOffset, worldOrigin, self._emitMatrix);
        }

        for (let i = 0; i < count; ++i) {
            const particle = self.processor.getFreeParticle();
            if (particle === null) {
                return;
            }
            particle.particleSystem = self;
            particle.reset();

            const rand = pseudoRandom(randomRangeInt(0, bits.INT_MAX));

            if (self._shapeModule && self._shapeModule.enable) {
                self._shapeModule.emit(particle);
            } else {
                Vec3.set(particle.position, 0, 0, 0);
                Vec3.copy(particle.velocity, particleEmitZAxis);
            }

            if (self._textureAnimationModule && self._textureAnimationModule.enable) {
                self._textureAnimationModule.init(particle);
            }

            const alignToDirection = self._shapeModule?.enable && self._shapeModule.alignToDirection;
            if (alignToDirection) {
                Vec3.copy(_emitDirection, particle.velocity);
                if (self._simulationSpace === ParticleSpace.World) {
                    Vec3.transformQuat(_emitDirection, _emitDirection, self._emitRotation);
                }
            }

            const curveStartSpeed = self.startSpeed.evaluate(loopDelta, rand)!;
            Vec3.multiplyScalar(particle.velocity, particle.velocity, curveStartSpeed);

            if (self._simulationSpace === ParticleSpace.World) {
                Vec3.transformMat4(particle.position, particle.position, self._emitMatrix);
                Vec3.transformQuat(particle.velocity, particle.velocity, self._emitRotation);
            } else if (worldOrigin) {
                particle.position.add(self._eventOffset);
            }

            Vec3.copy(particle.ultimateVelocity, particle.velocity);
            // apply startRotation.
            if (self.startRotation3D) {
                // eslint-disable-next-line max-len
                particle.startEuler.set(self.startRotationX.evaluate(loopDelta, rand), self.startRotationY.evaluate(loopDelta, rand), self.startRotationZ.evaluate(loopDelta, rand));
            } else {
                particle.startEuler.set(0, 0, self.startRotationZ.evaluate(loopDelta, rand));
            }
            if (alignToDirection && _emitDirection.lengthSqr() > 0) {
                // Align before applying start rotation, in simulation space. Use the
                // shape direction so zero start speed still has a defined orientation.
                Vec3.normalize(_emitDirection, _emitDirection);
                Quat.rotationTo(_alignRotation, particleEmitZAxis, _emitDirection);
                const r2d = 180 / Math.PI;
                Quat.fromEuler(_startRotation, particle.startEuler.x * r2d, particle.startEuler.y * r2d, particle.startEuler.z * r2d);
                Quat.multiply(_startRotation, _alignRotation, _startRotation);
                Quat.toEuler(particle.startEuler, _startRotation);
                particle.startEuler.multiplyScalar(1 / r2d);
            }
            particle.rotation.set(particle.startEuler);

            // apply startSize.
            if (self.startSize3D) {
                Vec3.set(
                    particle.startSize,
                    self.startSizeX.evaluate(loopDelta, rand)!,
                    self.startSizeY.evaluate(loopDelta, rand)!,
                    self.startSizeZ.evaluate(loopDelta, rand)!,
                );
            } else {
                Vec3.set(particle.startSize, self.startSizeX.evaluate(loopDelta, rand)!, 1, 1);
                particle.startSize.y = particle.startSize.x;
            }
            Vec3.copy(particle.size, particle.startSize);

            // apply startColor.
            particle.startColor.set(self.startColor.evaluate(loopDelta, rand));
            particle.color.set(particle.startColor);

            // apply startLifetime.
            particle.startLifetime = self.startLifetime.evaluate(loopDelta, rand)! + dt;
            particle.remainingLifetime = particle.startLifetime;

            particle.randomSeed = randomRangeInt(0, 233280);
            particle.loopCount++;

            self.processor.setNewParticle(particle, worldOrigin && (self._simulationSpace === ParticleSpace.World ? worldOrigin : self._eventOffset));
        } // end of particles forLoop.
    }

    // initialize particle system as though it had already completed a full cycle.
    private _prewarmSystem (): void {
        if (this._trailModule?.enable && !this._trailModule.inited && !this.renderer.useGPU) this._syncTrailModule();
        this.startDelay.mode = Mode.Constant; // clear startDelay.
        this.startDelay.constant = 0;
        const dt = 1.0; // should use varying value?
        const cnt = this.duration / dt;

        for (let i = 0; i < cnt; ++i) {
            this._time += dt;
            this._emit(dt);
            this.processor.updateParticles(dt);
        }
    }

    // internal function
    private _emit (dt: number): void {
        const self = this;
        // emit particles.
        const startDelay = self.startDelay.evaluate(0, 1)!;
        if (self._time > startDelay) {
            const timeLeft = self._time - (self.duration + startDelay);
            if (timeLeft > dt) {
                // self._time = startDelay; // delay will not be applied from the second loop.(Unity)
                // self._emitRateTimeCounter = 0.0;
                // self._emitRateDistanceCounter = 0.0;
                if (!self.loop) {
                    self._isEmitting = false;
                }
            }

            if (!self._isEmitting) return;

            const randTime = isCurveTwoValues(self.rateOverTime) ? pseudoRandom(randomRangeInt(0, bits.INT_MAX)) : 1;
            // emit by rateOverTime
            self._emitRateTimeCounter += self.rateOverTime.evaluate(self._time / self.duration, randTime)! * dt;
            if (self._emitRateTimeCounter > 1) {
                const emitNum = Math.floor(self._emitRateTimeCounter);
                self._emitRateTimeCounter -= emitNum;
                self.emit(emitNum, dt);
            }

            const randDist = isCurveTwoValues(self.rateOverDistance) ? pseudoRandom(randomRangeInt(0, bits.INT_MAX)) : 1;
            // emit by rateOverDistance
            const rateOverDistance = self.rateOverDistance.evaluate(self._time / self.duration, randDist)!;
            if (rateOverDistance > 0) {
                Vec3.copy(self._oldWPos, self._curWPos);
                self.node.getWorldPosition(self._curWPos);
                const distance = Vec3.distance(self._curWPos, self._oldWPos);
                self._emitRateDistanceCounter += distance * rateOverDistance;
            }

            if (self._emitRateDistanceCounter > 1) {
                const emitNum = Math.floor(self._emitRateDistanceCounter);
                self._emitRateDistanceCounter -= emitNum;
                self.emit(emitNum, dt);
            }

            // bursts
            if (timeLeft <= 0 || self.loop) {
                for (const burst of self.bursts) {
                    burst.update(self, dt);
                }
            }
        }
    }

    private _resetPosition (): void {
        this.node.getWorldPosition(this._oldWPos);
        Vec3.copy(this._curWPos, this._oldWPos);
    }

    /** Called when collision messages are enabled, including the impact that kills a particle.
     * The default handler dispatches collision sub-emitters at the world-space contact position.
     */
    public onParticleCollision (particle: Particle, worldPosition: Vec3): void {
        this.triggerSubEmitters(SubEmitterEvent.Collision, worldPosition, true);
    }
    /** Dispatch an event at a position in this system's simulation space.
     * Custom collision handlers can dispatch SubEmitterEvent.Collision here.
     */
    public triggerSubEmitters (event: SubEmitterEvent, position: Vec3, worldSpace = false): void {
        if (!this.subEmitters.length || this._dispatchingSubEmitters || this.renderer.useGPU) return;
        this._dispatchingSubEmitters = true;
        try {
            const origin = this._eventOrigin;
            if (worldSpace || this.simulationSpace === ParticleSpace.World) {
                origin.set(position);
            } else {
                Vec3.transformMat4(origin, position, this.getParticleWorldMatrix(this._eventMatrix));
            }
            for (const entry of this.subEmitters) {
                if (entry?.event !== event || !(entry.count >= 1) || !entry.emitter?.isValid) continue;
                const target = entry.emitter.getComponent(ParticleSystem);
                if (!target?.enabledInHierarchy || !target.processor || target.renderer.useGPU
                    || target._dispatchingSubEmitters || target._isPaused) continue;
                if (!(entry.triggerProbability > 0) || (entry.triggerProbability < 1 && random() >= entry.triggerProbability)) continue;
                if (!target._isPlaying) {
                    target._isPlaying = true;
                    target._isStopped = false;
                    target._isEmitting = false;
                    if (target.processor.model) target.processor.model.enabled = true;
                    if (target._trailModule?.enable) target._trailModule.play();
                }
                target.emit(Math.floor(entry.count), 0, origin);
            }
        } finally {
            this._dispatchingSubEmitters = false;
        }
    }

    private addBurst (burst: Burst): void {
        this.bursts.push(burst);
    }

    private removeBurst (burst: Burst): void {
        const i = this.bursts.indexOf(burst);
        if (i > -1) {
            this.bursts.splice(i, 1);
        }
    }

    /**
     * @ignore
     */
    get isPlaying (): boolean {
        return this._isPlaying;
    }

    /**
     * @en Query particle system is paused or not.
     * @zh 获取粒子系统当前是否已经暂停运行。
     */
    get isPaused (): boolean {
        return this._isPaused;
    }

    /**
     * @en Query particle system is stopped or not.
     * @zh 获取粒子系统当前是否已经停止。
     */
    get isStopped (): boolean {
        return this._isStopped;
    }

    /**
     * @en Query particle system is emitting or not.
     * @zh 获取粒子系统当前是否还在发射。
     */
    get isEmitting (): boolean {
        return this._isEmitting;
    }

    /**
     * @en Query particle system simulation time.
     * @zh 获取粒子系统运行时间。
     */
    get time (): number {
        return this._time;
    }

    /**
     * @deprecated since v3.5.0, this is an engine private interface that will be removed in the future.
     */
    public _onBeforeSerialize (props): any {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-return
        return this.dataCulling ? props.filter((p: string): any => !PARTICLE_MODULE_PROPERTY.includes(p) || (this[p] && this[p].enable)) : props;
    }

    /**
     * @en Gets the preview of noise texture.
     * @zh 获取噪声图预览。
     * @param width @en Noise texture width @zh 噪声图宽度
     * @param height @en Noise texture height @zh 噪声图高度
     * @returns @en Noise texture RGB pixel array @zh 噪声图 RGB 纹理数组
     */
    public getNoisePreview (width: number, height: number): number[] {
        const out: number[] = [];
        if (this.processor) {
            this.processor.getNoisePreview(out, width, height);
        }
        return out;
    }
}
