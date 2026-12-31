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

import { EDITOR_NOT_IN_PREVIEW, USE_PARTICLE_BATCH } from 'internal:constants';
import { SubEmitterEvent } from '../sub-emitter';
import { builtinResMgr } from '../../asset/asset-manager';
import { Material, Texture2D } from '../../asset/assets';
import { AttributeName, Format, Attribute, FormatInfos } from '../../gfx';
import { geometry, Mat4, Vec2, Vec3, Vec4, pseudoRandom, Quat, EPSILON, approx, RecyclePool, warn, Color, v3 } from '../../core';
import { MaterialInstance, IMaterialInstanceInfo } from '../../render-scene/core/material-instance';
import { MacroRecord } from '../../render-scene/core/pass-utils';
import { ParticleAlignmentSpace, ParticleRenderMode, ParticleSpace } from '../enum';
import { Particle, IParticleModule, PARTICLE_MODULE_ORDER, PARTICLE_MODULE_NAME } from '../particle';
import { ParticleSystemRendererBase } from './particle-system-renderer-base';
import { Camera } from '../../render-scene/scene/camera';
import { Pass } from '../../render-scene';
import { ParticleNoise } from '../noise';
import { NoiseModule } from '../animator/noise-module';
import { isCurveTwoValues } from '../particle-general-function';
import { getParticleMeshExtent, getParticlePadding, includeParticlePlaneProjection } from '../particle-bounds';
import type { ParticleSystem } from '../particle-system';
import type ParticleSystemRenderer from './particle-system-renderer-data';

const _tempNodeScale = new Vec4();
const _tempAttribUV = v3();
const _tempWorldTrans = new Mat4();
const _minOriginOffset = new Vec3();
const _maxOriginOffset = new Vec3();
const _originOffset = new Vec3();
const _node_rot = new Quat();

const _animModule = [
    '_colorOverLifetimeModule',
    '_sizeOvertimeModule',
    '_velocityOvertimeModule',
    '_forceOvertimeModule',
    '_forceFieldModule',
    '_limitVelocityOvertimeModule',
    '_rotationOvertimeModule',
    '_textureAnimationModule',
    '_noiseModule',
];

const _uvs = [
    0, 0, // bottom-left
    1, 0, // bottom-right
    0, 1, // top-left
    1, 1, // top-right
];

const CC_USE_WORLD_SPACE = 'CC_USE_WORLD_SPACE';
const CC_USE_EMBEDDED_ALPHA = 'CC_USE_EMBEDDED_ALPHA';

const CC_RENDER_MODE = 'CC_RENDER_MODE';
const ROTATION_OVER_TIME_MODULE_ENABLE = 'ROTATION_OVER_TIME_MODULE_ENABLE';
const USE_NORMAL_MAP = 'USE_NORMAL_MAP';
const INSTANCE_PARTICLE = 'CC_INSTANCE_PARTICLE';
const RENDER_MODE_BILLBOARD = 0;
const RENDER_MODE_STRETCHED_BILLBOARD = 1;
const RENDER_MODE_HORIZONTAL_BILLBOARD = 2;
const RENDER_MODE_VERTICAL_BILLBOARD = 3;
const RENDER_MODE_MESH = 4;

const ATTR_POSITION = AttributeName.ATTR_POSITION;
const ATTR_NORMAL = AttributeName.ATTR_NORMAL;
const ATTR_COLOR = AttributeName.ATTR_COLOR;
const ATTR_COLOR1 = AttributeName.ATTR_COLOR1;
const ATTR_TEX_COORD = AttributeName.ATTR_TEX_COORD;
const ATTR_TEX_COORD1 = AttributeName.ATTR_TEX_COORD1;
const ATTR_TEX_COORD2 = AttributeName.ATTR_TEX_COORD2;
const ATTR_TEX_COORD3 = AttributeName.ATTR_TEX_COORD3;
const ATTR_TEX_COORD4 = AttributeName.ATTR_TEX_COORD4;

function createAttribute (name: AttributeName, format: Format, isNormalized = false, stream = 0, isInstanced = false, location = 0): Attribute {
    return new Attribute(name, format, isNormalized, stream, isInstanced, location);
}

const _vertex_attrs = [
    createAttribute(ATTR_POSITION, Format.RGB32F),       // position
    createAttribute(ATTR_TEX_COORD, Format.RGB32F),      // uv,frame idx
    createAttribute(ATTR_TEX_COORD1, Format.RGB32F),     // size
    createAttribute(ATTR_TEX_COORD2, Format.RGB32F),     // rotation
    createAttribute(ATTR_COLOR, Format.RGBA8, true),     // color
];

const _vertex_attrs_stretch = [
    createAttribute(ATTR_POSITION, Format.RGB32F),       // position
    createAttribute(ATTR_TEX_COORD, Format.RGB32F),      // uv,frame idx
    createAttribute(ATTR_TEX_COORD1, Format.RGB32F),     // size
    createAttribute(ATTR_TEX_COORD2, Format.RGB32F),     // rotation
    createAttribute(ATTR_COLOR, Format.RGBA8, true),     // color
    createAttribute(ATTR_COLOR1, Format.RGB32F),         // particle velocity
];

const _vertex_attrs_mesh = [
    createAttribute(ATTR_POSITION, Format.RGB32F),       // particle position
    createAttribute(ATTR_TEX_COORD, Format.RGB32F),      // uv,frame idx
    createAttribute(ATTR_TEX_COORD1, Format.RGB32F),     // size
    createAttribute(ATTR_TEX_COORD2, Format.RGB32F),     // rotation
    createAttribute(ATTR_COLOR, Format.RGBA8, true),     // particle color
    createAttribute(ATTR_TEX_COORD3, Format.RGB32F),     // mesh position
    createAttribute(ATTR_NORMAL, Format.RGB32F),         // mesh normal
    createAttribute(ATTR_COLOR1, Format.RGBA8, true),    // mesh color
];

const _vertex_attrs_ins = [
    createAttribute(ATTR_TEX_COORD4, Format.RGBA32F, false, 0, true),    // position,frame idx
    createAttribute(ATTR_TEX_COORD1, Format.RGB32F, false, 0, true),     // size
    createAttribute(ATTR_TEX_COORD2, Format.RGB32F, false, 0, true),     // rotation
    createAttribute(ATTR_COLOR, Format.RGBA8, true, 0, true),            // color
    createAttribute(ATTR_TEX_COORD, Format.RGB32F, false, 1),            // uv
];

const _vertex_attrs_stretch_ins = [
    createAttribute(ATTR_TEX_COORD4, Format.RGBA32F, false, 0, true),    // position,frame idx
    createAttribute(ATTR_TEX_COORD1, Format.RGB32F, false, 0, true),     // size
    createAttribute(ATTR_TEX_COORD2, Format.RGB32F, false, 0, true),     // rotation
    createAttribute(ATTR_COLOR, Format.RGBA8, true, 0, true),            // color
    createAttribute(ATTR_COLOR1, Format.RGB32F, false, 0, true),         // particle velocity
    createAttribute(ATTR_TEX_COORD, Format.RGB32F, false, 1),            // uv
];

const _vertex_attrs_mesh_ins = [
    createAttribute(ATTR_TEX_COORD4, Format.RGBA32F, false, 0, true),    // particle position,frame idx
    createAttribute(ATTR_TEX_COORD1, Format.RGB32F, false, 0, true),     // size
    createAttribute(ATTR_TEX_COORD2, Format.RGB32F, false, 0, true),     // rotation
    createAttribute(ATTR_COLOR, Format.RGBA8, true, 0, true),            // particle color
    createAttribute(ATTR_TEX_COORD, Format.RGB32F, false, 1),            // mesh uv
    createAttribute(ATTR_TEX_COORD3, Format.RGB32F, false, 1),           // mesh position
    createAttribute(ATTR_NORMAL, Format.RGB32F, false, 1),               // mesh normal
    createAttribute(ATTR_COLOR1, Format.RGBA8, true, 1),                 // mesh color
];

const _matInsInfo: IMaterialInstanceInfo = {
    parent: null!,
    owner: null!,
    subModelIdx: 0,
};

export class PVData {
    public position: Vec3;
    public texcoord: Vec3;
    public size: Vec3;
    public rotation: Vec3;
    public color: number;
    public velocity: Vec3 | null;

    constructor () {
        this.position = v3();
        this.texcoord = v3();
        this.size = v3();
        this.rotation = v3();
        this.color = 0;
        this.velocity = null;
    }
}

export default class ParticleSystemRendererCPU extends ParticleSystemRendererBase {
    private _defines: MacroRecord;
    private _trailDefines: MacroRecord;
    private _frameTile_velLenScale: Vec4;
    private _tmp_velLenScale: Vec4;
    private _defaultMat: Material | null = null;
    private _node_scale: Vec3;
    private _particleVertexData: PVData;
    // A collision callback may prewarm another system before this pass resumes.
    private readonly _collisionWorld = new Mat4();
    private readonly _collisionInverse = new Mat4();
    private readonly _parentInverse = new Mat4();
    private readonly _frameStart = new Vec3();
    private readonly _contacts: Vec3[] = [];
    private _contactCount = 0;
    private _updateVersion = 0;
    private readonly _recordContact = (_particle: Particle, position: Vec3): void => {
        const index = this._contactCount++;
        (this._contacts[index] ??= new Vec3()).set(position);
    };

    private _particles: RecyclePool<Particle> | null = null;
    private readonly _eventOrigins = new Map<Particle, Vec3>();
    private readonly _eventBounds = new geometry.AABB();
    private readonly _liveBounds = new geometry.AABB();
    private readonly _liveMin = new Vec3();
    private readonly _liveMax = new Vec3();
    private readonly _liveSize = new Vec3();
    // Remaining lifetime of the last particle affected by spatial motion or drag.
    // A particle at zero remaining lifetime is still rendered for this frame.
    private _liveBoundsLifetime = -1;
    private _defaultTrailMat: Material | null = null;
    private _updateList: Map<string, IParticleModule> = new Map<string, IParticleModule>();
    private _animateList: Map<string, IParticleModule> = new Map<string, IParticleModule>();
    private _runAnimateList: IParticleModule[] = [];
    private _fillDataFunc: ((p: Particle, idx: number, fi: number) => void) | null = null;
    private _uScaleHandle = 0;
    private _uLenHandle = 0;
    private _uNodeRotHandle = 0;
    private _alignSpace = ParticleAlignmentSpace.View;
    private _inited = false;
    private _localMat: Mat4 = new Mat4();
    private _gravity: Vec4 = new Vec4();

    constructor (info: ParticleSystemRenderer) {
        super(info);

        this._model = null;

        this._frameTile_velLenScale = new Vec4(1, 1, 0, 0);
        this._tmp_velLenScale = this._frameTile_velLenScale.clone();
        this._node_scale = v3();
        this._particleVertexData = new PVData();
        this._defines = {
            CC_USE_WORLD_SPACE: true,
            CC_USE_BILLBOARD: true,
            CC_USE_STRETCHED_BILLBOARD: false,
            CC_USE_HORIZONTAL_BILLBOARD: false,
            CC_USE_VERTICAL_BILLBOARD: false,
        };
        this._trailDefines = {
            CC_USE_WORLD_SPACE: true,
            // CC_DRAW_WIRE_FRAME: true,   // <wireframe debug>
        };
    }

    public onInit (ps: ParticleSystem): void {
        super.onInit(ps);

        this._particles = new RecyclePool((): Particle => new Particle(this), 16);
        this._setVertexAttrib();
        this._setFillFunc();
        this._initModuleList();
        this._initModel();
        this.updateMaterialParams();
        this.updateTrailMaterial();
        this.setVertexAttributes();
        this._inited = true;
    }

    public clear (): void {
        ++this._updateVersion;
        super.clear();
        this._particles!.reset();
        this._eventOrigins.clear();
        this._liveBoundsLifetime = -1;
        if (this._particleSystem && this._particleSystem._trailModule) {
            this._particleSystem._trailModule.clear();
        }
        this.updateRenderData();
        this._model!.enabled = false;
    }

    public updateRenderMode (): void {
        this._setVertexAttrib();
        this._setFillFunc();
        this.updateMaterialParams();
        this.setVertexAttributes();
    }

    public onDestroy (): void {
        ++this._updateVersion;
        this._eventOrigins.clear();
        this._particles?.destroy();
        super.onDestroy();
    }

    public getFreeParticle (): Particle | null {
        if (this._particleSystem && this._particles!.length >= this._particleSystem.capacity) {
            return null;
        }
        return this._particles!.add();
    }

    public getDefaultTrailMaterial (): Material | null {
        return this._defaultTrailMat;
    }

    public setNewParticle (p: Particle, eventOrigin?: Vec3): void {
        if (eventOrigin) this._eventOrigins.set(p, eventOrigin.clone());
        this._particleSystem!.triggerSubEmitters(SubEmitterEvent.Birth, p.position);
    }

    public getCullingBounds (emitterBounds: geometry.AABB): geometry.AABB {
        if (!this._eventOrigins.size && this._liveBoundsLifetime < 0) return emitterBounds;
        const ps = this._particleSystem!;
        const local = ps.simulationSpace !== ParticleSpace.World;
        if (local || this._eventOrigins.size) ps.getParticleWorldMatrix(_tempWorldTrans);
        const bounds = this._eventOrigins.size ? this._getEventBounds(emitterBounds, ps, local) : emitterBounds;
        if (this._liveBoundsLifetime < 0) return bounds;

        // The emitter box is sampled at 60 Hz. Include the actual trajectory
        // without changing either the authored box or the sampled event offsets.
        const live = geometry.AABB.fromPoints(this._liveBounds, this._liveMin, this._liveMax);
        if (local) geometry.AABB.transform(live, live, _tempWorldTrans);
        const scale = ps.scaleSpace === ParticleSpace.Local ? ps.node.scale : ps.node.worldScale;
        const extent = getParticleMeshExtent(ps);
        live.halfExtents.x += this._liveSize.x * Math.abs(scale.x) * extent;
        live.halfExtents.y += this._liveSize.y * Math.abs(scale.y) * extent;
        live.halfExtents.z += this._liveSize.z * Math.abs(scale.z) * extent;
        return geometry.AABB.merge(live, live, bounds);
    }

    private _getEventBounds (emitterBounds: geometry.AABB, ps: ParticleSystem, local: boolean): geometry.AABB {
        const nodeOrigin = ps.node.worldPosition;
        _minOriginOffset.set(0, 0, 0);
        _maxOriginOffset.set(0, 0, 0);
        let maxLifetime = 0;
        for (const [p, origin] of this._eventOrigins) {
            const world = local ? Vec3.transformMat4(_originOffset, origin, _tempWorldTrans) : origin;
            Vec3.subtract(_originOffset, world, nodeOrigin);
            Vec3.min(_minOriginOffset, _minOriginOffset, _originOffset);
            Vec3.max(_maxOriginOffset, _maxOriginOffset, _originOffset);
            maxLifetime = Math.max(maxLifetime, p.startLifetime);
        }
        includeParticlePlaneProjection(_minOriginOffset, _maxOriginOffset, ps, emitterBounds, this._runAnimateList.length > 0);
        geometry.AABB.fromPoints(this._eventBounds, _minOriginOffset, _maxOriginOffset);
        this._eventBounds.center.add(emitterBounds.center);
        this._eventBounds.halfExtents.add(emitterBounds.halfExtents);
        if (ps._forceFieldModule?.enable || ps.collisionModule.enable) {
            this._eventBounds.halfExtents.add(getParticlePadding(_originOffset, maxLifetime, _tempWorldTrans, ps));
        }
        return this._eventBounds;
    }

    private _initModuleList (): void {
        _animModule.forEach((val: string): void => {
            if (!this._particleSystem) {
                return;
            }
            const pm = this._particleSystem[val] as IParticleModule;
            if (pm && pm.enable) {
                if (pm.needUpdate) {
                    this._updateList.set(pm.name, pm);
                }

                if (pm.needAnimate) {
                    this._animateList.set(pm.name, pm);
                }
            }
        });

        // reorder
        this._runAnimateList.length = 0;
        for (let i = 0, len = PARTICLE_MODULE_ORDER.length; i < len; i++) {
            const p = this._animateList.get(PARTICLE_MODULE_ORDER[i]);
            if (p) {
                this._runAnimateList.push(p);
            }
        }
    }

    public enableModule (name: string, val: boolean, pm: IParticleModule): void {
        if (val) {
            if (pm.needUpdate) {
                this._updateList.set(pm.name, pm);
            }

            if (pm.needAnimate) {
                this._animateList.set(pm.name, pm);
            }
        } else {
            this._animateList.delete(name);
            this._updateList.delete(name);
        }
        // reorder
        this._runAnimateList.length = 0;
        for (let i = 0, len = PARTICLE_MODULE_ORDER.length; i < len; i++) {
            const p = this._animateList.get(PARTICLE_MODULE_ORDER[i]);
            if (p) {
                this._runAnimateList.push(p);
            }
        }

        this.updateMaterialParams();
        // Future emissions can leave the old sampled box before any live
        // particle is available to extend it.
        if ((name === PARTICLE_MODULE_NAME.LIMIT || name === PARTICLE_MODULE_NAME.FORCE_FIELD) && this._particleSystem?.renderCulling) {
            this._particleSystem._calculateBounding(false);
        }
    }

    public updateAlignSpace (space: number): void {
        this._alignSpace = space;
    }

    public getDefaultMaterial (): Material | null {
        return this._defaultMat;
    }

    public updateRotation (pass: Pass | null): void {
        if (pass) {
            this.doUpdateRotation(pass);
        }
    }

    private doUpdateRotation (pass: Pass): void {
        const mode = this._renderInfo!.renderMode;
        if (mode !== ParticleRenderMode.Mesh && this._alignSpace === ParticleAlignmentSpace.View) {
            return;
        }

        const ps = this._particleSystem;
        if (mode === ParticleRenderMode.Mesh && ps?._shapeModule?.enable && ps._shapeModule.alignToDirection) {
            // Aligned particle rotations are already in simulation space. The mesh
            // shader only needs the remaining simulation-to-world rotation.
            if (ps.simulationSpace === ParticleSpace.Local) {
                ps.node.getWorldRotation(_node_rot);
            } else {
                _node_rot.set(0, 0, 0, 1);
            }
        } else if (this._alignSpace === ParticleAlignmentSpace.Local) {
            this._particleSystem?.node.getRotation(_node_rot);
        } else if (this._alignSpace === ParticleAlignmentSpace.World) {
            this._particleSystem?.node.getWorldRotation(_node_rot);
        } else if (this._alignSpace === ParticleAlignmentSpace.View) {
            // Quat.fromEuler(_node_rot, 0.0, 0.0, 0.0);
            _node_rot.set(0.0, 0.0, 0.0, 1.0);
            const cameraLst: Camera[] | undefined = this._particleSystem?.node.scene.renderScene?.cameras;
            if (cameraLst !== undefined) {
                for (let i = 0; i < cameraLst?.length; ++i) {
                    const camera: Camera = cameraLst[i];
                    // eslint-disable-next-line max-len
                    const checkCamera: boolean = !EDITOR_NOT_IN_PREVIEW ? (camera.visibility & this._particleSystem!.node.layer) === this._particleSystem!.node.layer : camera.name === 'Editor Camera';
                    if (checkCamera) {
                        Quat.fromViewUp(_node_rot, camera.forward);
                        break;
                    }
                }
            }
        } else {
            _node_rot.set(0.0, 0.0, 0.0, 1.0);
        }
        pass.setUniform(this._uNodeRotHandle, _node_rot);
    }

    public updateScale (pass: Pass | null): void {
        if (pass) {
            this.doUpdateScale(pass);
        }
    }

    private doUpdateScale (pass: Pass): void {
        this.updateWorldTransform(pass);
        const nodeScale = this._node_scale;
        switch (this._particleSystem?.scaleSpace) {
        case ParticleSpace.Local:
            this._particleSystem?.node.getScale(nodeScale);
            break;
        case ParticleSpace.World:
            this._particleSystem?.node.getWorldScale(nodeScale);
            break;
        default:
            break;
        }
        // NOTE: the `_node_scale` should be a Vec3, but we implement `scale` uniform property as a Vec4,
        // here we pass a temperate Vec4 object to prevent creating Vec4 object every time we set uniform.
        pass.setUniform(this._uScaleHandle, _tempNodeScale.set(nodeScale.x, nodeScale.y, nodeScale.z));
    }

    private noise: ParticleNoise = new ParticleNoise();

    private _removeParticle (ps: ParticleSystem, p: Particle, index: number): void {
        if (ps._trailModule?.enable) ps._trailModule.removeParticle(p);
        ps.triggerSubEmitters(SubEmitterEvent.Death, p.position);
        this._eventOrigins.delete(p);
        this._particles!.removeAt(index);
    }

    public updateParticles (dt: number): number {
        const ps = this._particleSystem;
        if (!ps) {
            return this._particles!.length;
        }

        const updateVersion = ++this._updateVersion;
        const mat: Material | null = ps.getMaterialInstance(0) || this._defaultMat;
        const pass = mat?.passes[0];
        if (pass) {
            this.doUpdateScale(pass);
            this.doUpdateRotation(pass);
        }

        if (this._updateList.size) {
            ps.getParticleWorldMatrix(_tempWorldTrans);
            this._updateList.forEach((module) => module.update(ps.simulationSpace, _tempWorldTrans));
        }
        const trailModule = ps._trailModule;
        const trailEnable = trailModule && trailModule.enable;
        if (trailEnable) {
            trailModule.update(dt, mat);
        }

        let collision = ps.collisionModule;
        let collide = dt > 0 && collision.enable && (collision.usePlane || collision.useColliders);
        let world: Mat4 | null = null;
        if (collide && ps.simulationSpace !== ParticleSpace.World) {
            world = ps.getParticleWorldMatrix(this._collisionWorld);
            collide = Mat4.determinant(world) !== 0;
            if (collide) Mat4.invert(this._collisionInverse, world);
        }
        if (collide) collision.prepare(ps.scaleSpace === ParticleSpace.Local ? ps.node.scale : ps.node.worldScale);
        let physics = collide ? ps.getCollisionPhysics() : undefined;

        const useGravity = !ps.gravityModifier.isZero();
        if (useGravity) {
            if (ps.simulationSpace === ParticleSpace.Local) {
                const r: Quat = ps.node.getRotation();
                Mat4.fromQuat(this._localMat, r);
                this._localMat.transpose(); // just consider rotation, use transpose as invert
            }

            if (ps.node.parent) {
                const r: Quat = ps.node.parent.worldRotation;
                Mat4.fromQuat(this._parentInverse, r);
                this._parentInverse.transpose();
            }
        }

        // Drag at higher simulation rates can travel beyond the 60 Hz estimate.
        // Keep tracking particles already affected when a module is switched off.
        const limit = ps._limitVelocityOvertimeModule;
        const trackMotion = collide || (ps._forceFieldModule?.enable && ps._forceFieldModule.hasVolume)
            || (limit?.enable && limit.drag && !limit.drag.isZero());
        const remaining = this._liveBoundsLifetime - dt;
        const trackBounds = ps.renderCulling && (trackMotion || remaining >= 0);
        if (trackBounds) {
            this._liveMin.set(Infinity, Infinity, Infinity);
            this._liveMax.set(-Infinity, -Infinity, -Infinity);
            this._liveSize.set(0, 0, 0);
        }
        this._liveBoundsLifetime = -1;
        for (let i = this._particles!.length - 1; i >= 0; i--) {
            const p = this._particles!.data[i];
            p.remainingLifetime -= dt;
            p.resetAnimatedVelocity();

            if (p.remainingLifetime < 0.0) {
                this._removeParticle(ps, p, i);
                continue;
            }

            // apply gravity when both the mode is not Constant and the value is not 0.
            if (useGravity) {
                const rand = isCurveTwoValues(ps.gravityModifier) ? pseudoRandom(p.randomSeed) : 0;
                if (ps.simulationSpace === ParticleSpace.Local) {
                    const time = 1 - p.remainingLifetime / p.startLifetime;
                    const gravityFactor = -ps.gravityModifier.evaluate(time, rand)! * 9.8 * dt;
                    this._gravity.x = 0.0;
                    this._gravity.y = gravityFactor;
                    this._gravity.z = 0.0;
                    this._gravity.w = 1.0;
                    if (!approx(gravityFactor, 0.0, EPSILON)) {
                        if (ps.node.parent) {
                            this._gravity = this._gravity.transformMat4(this._parentInverse);
                        }
                        this._gravity = this._gravity.transformMat4(this._localMat);

                        p.velocity.x += this._gravity.x;
                        p.velocity.y += this._gravity.y;
                        p.velocity.z += this._gravity.z;
                    }
                } else {
                    // apply gravity.
                    p.velocity.y -= ps.gravityModifier.evaluate(1 - p.remainingLifetime / p.startLifetime, rand)! * 9.8 * dt;
                }
            }
            p.velocityMultiplier = 1;
            Vec3.copy(p.ultimateVelocity, p.velocity);

            if (collide) this._frameStart.set(p.position);
            this._runAnimateList.forEach((value): void => {
                value.animate(p, dt);
            });

            if (collide) {
                this._contactCount = 0;
                const record = collision.sendCollisionMessages || ps.subEmitters.length ? this._recordContact : undefined;
                collision.move(p, dt, world, this._collisionInverse, physics, this._frameStart, record);
                if (this._contactCount) {
                    // move stops recording at the killing contact. Dispatch it before Death.
                    const killedByImpact = p.remainingLifetime < 0;
                    const { mode, usePlane, useColliders, collidesWith } = collision;
                    for (let j = 0; j < this._contactCount; ++j) {
                        if (collision.sendCollisionMessages) ps.onParticleCollision(p, this._contacts[j]);
                        else ps.triggerSubEmitters(SubEmitterEvent.Collision, this._contacts[j], true);
                        // A handler can switch processors, re-enter simulation, or clear and
                        // emit again into the same pool slots. Never resume the stale pass.
                        if (ps.processor !== this || !this._model) return ps.getParticleCount();
                        if (updateVersion !== this._updateVersion) {
                            this._model.enabled = this._particles!.length > 0;
                            return this._particles!.length;
                        }
                        if (!killedByImpact && p.remainingLifetime < 0) break;
                    }
                    // A callback can change the query target for the remaining particles.
                    if (i > 0) {
                        const next = ps.collisionModule;
                        collide = next.enable && (next.usePlane || next.useColliders);
                        if (collide && (next !== collision || next.mode !== mode || next.usePlane !== usePlane
                            || next.useColliders !== useColliders || next.collidesWith !== collidesWith)) {
                            collision = next;
                            collision.prepare(ps.scaleSpace === ParticleSpace.Local ? ps.node.scale : ps.node.worldScale);
                            physics = ps.getCollisionPhysics();
                        }
                    }
                }
                if (p.remainingLifetime < 0) {
                    this._removeParticle(ps, p, i);
                    continue;
                }
            } else {
                Vec3.scaleAndAdd(p.position, p.position, p.ultimateVelocity, dt);
            }
            if (trackBounds) {
                this._liveBoundsLifetime = trackMotion ? Math.max(this._liveBoundsLifetime, p.remainingLifetime) : remaining;
                Vec3.min(this._liveMin, this._liveMin, p.position);
                Vec3.max(this._liveMax, this._liveMax, p.position);
                this._liveSize.x = Math.max(this._liveSize.x, Math.abs(p.size.x));
                this._liveSize.y = Math.max(this._liveSize.y, Math.abs(p.size.y));
                this._liveSize.z = Math.max(this._liveSize.z, Math.abs(p.size.z));
            }
            if (trailEnable) {
                trailModule.animate(p, dt);
            }
        }

        this._model!.enabled = this._particles!.length > 0;
        return this._particles!.length;
    }

    public getNoisePreview (out: number[], width: number, height: number): void {
        this._runAnimateList.forEach((value): void => {
            if (value.name === PARTICLE_MODULE_NAME.NOISE) {
                const m = value as NoiseModule;
                m.getNoisePreview(out, this._particleSystem!, width, height);
            }
        });
    }

    // internal function
    public updateRenderData (): void {
        // update vertex buffer
        let idx = 0;
        for (let i = 0; i < this._particles!.length; ++i) {
            const p = this._particles!.data[i];
            let fi = 0;
            const textureModule = this._particleSystem!._textureAnimationModule;
            if (textureModule && textureModule.enable) {
                fi = p.frameIndex;
            }
            idx = i * 4;
            this._fillDataFunc!(p, idx, fi);
        }
    }

    public beforeRender (): void {
        // because we use index buffer, per particle index count = 6.
        this._model!.updateIA(this._particles!.length);
    }

    public override updateWorldTransform (pass?: Pass): void {
        const ps = this._particleSystem;
        // Only BEFORE_DRAW supplies the final transform. Simulation updates individual passes earlier.
        const trail = pass ? null : ps?._trailModule;
        const transform = trail?.enable && ps?.scaleSpace === ParticleSpace.Local ? ps.getParticleWorldMatrix(_tempWorldTrans) : undefined;
        super.updateWorldTransform(pass, transform);
        if (trail?.enable) trail.updateRenderTransform(transform);
        // The component refreshes eligibility after late transforms, even while playback is paused.
        if (!USE_PARTICLE_BATCH || pass || !this._model || !ps) return;
        const group = ps.drawBatchGroup;
        const material = group && (ps.getMaterialInstance(0) || this._defaultMat);
        const builtin = material && builtinResMgr.get<Material>('default-particle-material');
        this._model.setDrawBatchGroup(builtin && material && material.effectAsset === builtin.effectAsset ? group : '');
    }

    public getParticleCount (): number {
        return this._particles!.length;
    }

    public onMaterialModified (index: number, material: Material): void {
        if (!this._inited) {
            return;
        }

        if (index === 0) {
            this.updateMaterialParams();
        } else {
            this.updateTrailMaterial();
        }
    }

    public onRebuildPSO (index: number, material: Material): void {
        if (this._model && index === 0) {
            this._model.setSubModelMaterial(0, material);
        }
        const trailModule = this._particleSystem!._trailModule;
        const trailModel = trailModule?.getModel();
        if (trailModel && index === 1) {
            trailModel.setSubModelMaterial(0, material);
        }
    }

    private _setFillFunc (): void {
        if (this._renderInfo!.renderMode === ParticleRenderMode.Mesh) {
            this._fillDataFunc = this._fillMeshData;
        } else if (this._renderInfo!.renderMode === ParticleRenderMode.StrecthedBillboard) {
            this._fillDataFunc = this._fillStrecthedData;
        } else {
            this._fillDataFunc = this._fillNormalData;
        }
    }

    private _fillMeshData (p: Particle, idx: number, fi: number): void {
        const particleVertexData = this._particleVertexData;
        const i = idx / 4;
        Vec3.copy(particleVertexData.position, p.position);
        _tempAttribUV.z = fi;
        Vec3.copy(particleVertexData.texcoord, _tempAttribUV);
        Vec3.copy(particleVertexData.size, p.size);
        Vec3.copy(particleVertexData.rotation, p.rotation);
        particleVertexData.color = Color.toUint32(p.color);
        this._model!.addParticleVertexData(i, particleVertexData);
    }

    private _fillStrecthedData (p: Particle, idx: number, fi: number): void {
        const particleVertexData = this._particleVertexData;
        if (!this._useInstance) {
            for (let j = 0; j < 4; ++j) { // four verts per particle.
                Vec3.copy(particleVertexData.position, p.position);
                _tempAttribUV.x = _uvs[2 * j];
                _tempAttribUV.y = _uvs[2 * j + 1];
                _tempAttribUV.z = fi;
                Vec3.copy(particleVertexData.texcoord, _tempAttribUV);
                Vec3.copy(particleVertexData.size, p.size);
                Vec3.copy(particleVertexData.rotation, p.rotation);
                particleVertexData.color = Color.toUint32(p.color);
                particleVertexData.velocity = p.ultimateVelocity;
                this._model!.addParticleVertexData(idx++, particleVertexData);
            }
        } else {
            this._fillStrecthedDataIns(p, idx, fi);
        }
    }

    private _fillStrecthedDataIns (p: Particle, idx: number, fi: number): void {
        const particleVertexData = this._particleVertexData;
        const i = idx / 4;
        Vec3.copy(particleVertexData.position, p.position);
        _tempAttribUV.z = fi;
        Vec3.copy(particleVertexData.texcoord, _tempAttribUV);
        Vec3.copy(particleVertexData.size, p.size);
        Vec3.copy(particleVertexData.rotation, p.rotation);
        particleVertexData.color = Color.toUint32(p.color);
        particleVertexData.velocity = p.ultimateVelocity;
        this._model!.addParticleVertexData(i, particleVertexData);
    }

    private _fillNormalData (p: Particle, idx: number, fi: number): void {
        const particleVertexData = this._particleVertexData;
        if (!this._useInstance) {
            for (let j = 0; j < 4; ++j) { // four verts per particle.
                Vec3.copy(particleVertexData.position, p.position);
                _tempAttribUV.x = _uvs[2 * j];
                _tempAttribUV.y = _uvs[2 * j + 1];
                _tempAttribUV.z = fi;
                Vec3.copy(particleVertexData.texcoord, _tempAttribUV);
                Vec3.copy(particleVertexData.size, p.size);
                Vec3.copy(particleVertexData.rotation, p.rotation);
                this._particleVertexData.color = Color.toUint32(p.color);
                this._model!.addParticleVertexData(idx++, particleVertexData);
            }
        } else {
            this._fillNormalDataIns(p, idx, fi);
        }
    }

    private _fillNormalDataIns (p: Particle, idx: number, fi: number): void {
        const particleVertexData = this._particleVertexData;
        const i = idx / 4;
        Vec3.copy(particleVertexData.position, p.position);
        _tempAttribUV.z = fi;
        Vec3.copy(particleVertexData.texcoord, _tempAttribUV);
        Vec3.copy(particleVertexData.size, p.size);
        Vec3.copy(particleVertexData.rotation, p.rotation);
        this._particleVertexData.color = Color.toUint32(p.color);
        this._model!.addParticleVertexData(i, particleVertexData);
    }

    public updateVertexAttrib (): void {
        if (this._renderInfo!.renderMode !== ParticleRenderMode.Mesh) {
            return;
        }
        if (this._renderInfo!.mesh) {
            const format = this._renderInfo!.mesh.readAttributeFormat(0, AttributeName.ATTR_COLOR);
            if (format) {
                let type = Format.RGBA8;
                for (let i = 0; i < FormatInfos.length; ++i) {
                    if (FormatInfos[i].name === format.name) {
                        type = i;
                        break;
                    }
                }
                this._vertAttrs[7] = createAttribute(ATTR_COLOR1, type, true, !this._useInstance ? 0 : 1);
            } else { // mesh without vertex color
                const type = Format.RGBA8;
                this._vertAttrs[7] = createAttribute(ATTR_COLOR1, type, true, !this._useInstance ? 0 : 1);
            }
        }
    }

    private _setVertexAttrib (): void {
        if (!this._useInstance) {
            switch (this._renderInfo!.renderMode) {
            case ParticleRenderMode.StrecthedBillboard:
                this._vertAttrs = _vertex_attrs_stretch.slice();
                break;
            case ParticleRenderMode.Mesh:
                this._vertAttrs = _vertex_attrs_mesh.slice();
                break;
            default:
                this._vertAttrs = _vertex_attrs.slice();
            }
        } else {
            this._setVertexAttribIns();
        }
    }

    private _setVertexAttribIns (): void {
        switch (this._renderInfo!.renderMode) {
        case ParticleRenderMode.StrecthedBillboard:
            this._vertAttrs = _vertex_attrs_stretch_ins.slice();
            break;
        case ParticleRenderMode.Mesh:
            this._vertAttrs = _vertex_attrs_mesh_ins.slice();
            break;
        default:
            this._vertAttrs = _vertex_attrs_ins.slice();
        }
    }

    public updateMaterialParams (): void {
        if (!this._particleSystem) {
            return;
        }

        const ps = this._particleSystem;
        const shareMaterial = ps.sharedMaterial;
        if (shareMaterial != null) {
            this._renderInfo!.mainTexture = shareMaterial.getProperty('mainTexture', 0) as Texture2D;
        }

        // Renderer can destroy the cached instance when replacing a preview material.
        if (ps.sharedMaterial == null && (!this._defaultMat || !this._defaultMat.passes.length)) {
            _matInsInfo.parent = builtinResMgr.get<Material>('default-particle-material');
            _matInsInfo.owner = this._particleSystem;
            _matInsInfo.subModelIdx = 0;
            this._defaultMat = new MaterialInstance(_matInsInfo);
            _matInsInfo.parent = null!;
            _matInsInfo.owner = null!;
            _matInsInfo.subModelIdx = 0;
            if (this._renderInfo!.mainTexture !== null) {
                this._defaultMat.setProperty('mainTexture', this._renderInfo!.mainTexture);
            }
        }
        const mat: Material = ps.getMaterialInstance(0) || this._defaultMat!;
        // A custom material may still have an invalid or unavailable effect.
        if (!mat || !mat.passes.length) {
            warn('Particle material has no render passes. Check its effect import and selected technique.');
            return;
        }
        if (ps.simulationSpace === ParticleSpace.World) {
            this._defines[CC_USE_WORLD_SPACE] = true;
        } else {
            this._defines[CC_USE_WORLD_SPACE] = false;
        }

        const pass = mat.passes[0];
        this._uScaleHandle = pass.getHandle('scale');
        this._uLenHandle = pass.getHandle('frameTile_velLenScale');
        this._uNodeRotHandle = pass.getHandle('nodeRotation');

        const renderMode = this._renderInfo!.renderMode;
        const vlenScale = this._frameTile_velLenScale;
        if (renderMode === ParticleRenderMode.Billboard) {
            this._defines[CC_RENDER_MODE] = RENDER_MODE_BILLBOARD;
        } else if (renderMode === ParticleRenderMode.StrecthedBillboard) {
            this._defines[CC_RENDER_MODE] = RENDER_MODE_STRETCHED_BILLBOARD;
            vlenScale.z = this._renderInfo!.velocityScale;
            vlenScale.w = this._renderInfo!.lengthScale;
        } else if (renderMode === ParticleRenderMode.HorizontalBillboard) {
            this._defines[CC_RENDER_MODE] = RENDER_MODE_HORIZONTAL_BILLBOARD;
        } else if (renderMode === ParticleRenderMode.VerticalBillboard) {
            this._defines[CC_RENDER_MODE] = RENDER_MODE_VERTICAL_BILLBOARD;
        } else if (renderMode === ParticleRenderMode.Mesh) {
            this._defines[CC_RENDER_MODE] = RENDER_MODE_MESH;
        } else {
            warn(`particle system renderMode ${renderMode} not support.`);
        }
        const textureModule = ps._textureAnimationModule;
        if (textureModule && textureModule.enable) {
            const texture = mat.getProperty('mainTexture', 0) as Texture2D | null;
            if (texture && texture.isAlphaAtlas) {
                textureModule.scaleNumTilesXY(2);
                this._defines[CC_USE_EMBEDDED_ALPHA] = true;
            }
            Vec4.copy(this._tmp_velLenScale, vlenScale); // fix textureModule switch bug
            Vec2.set(this._tmp_velLenScale, textureModule.numTilesX, textureModule.numTilesY);
            pass.setUniform(this._uLenHandle, this._tmp_velLenScale);
        } else {
            pass.setUniform(this._uLenHandle, vlenScale);
        }

        let enable = false;
        const roationModule = this._particleSystem._rotationOvertimeModule;
        enable = roationModule ? roationModule.enable : false;
        this._defines[ROTATION_OVER_TIME_MODULE_ENABLE] = enable;
        // Explicitly clear the override when the material omits the disabled macro.
        const materialDefines = (shareMaterial || mat.parent || mat).passes[0]?.defines;
        this._defines[USE_NORMAL_MAP] = !!materialDefines?.[USE_NORMAL_MAP];

        this._defines[INSTANCE_PARTICLE] = this._useInstance;

        const matIns: MaterialInstance | null = ps.getMaterialInstance(0);
        if (matIns === null || matIns === undefined) {
            ps.setSharedMaterial(mat.parent, 0); // set material[0] as material for ui-mesh-renderer to use
            ps.setMaterialInstance(mat, 0);
        }

        mat.recompileShaders(this._defines);
        if (this._model) {
            this._model.updateMaterial(mat);
        }
    }

    public updateTrailMaterial (): void {
        if (!this._particleSystem) {
            return;
        }
        const ps = this._particleSystem;
        const trailModule = ps._trailModule;
        if (trailModule && trailModule.enable) {
            if (ps.simulationSpace === ParticleSpace.World || trailModule.space === ParticleSpace.World) {
                this._trailDefines[CC_USE_WORLD_SPACE] = true;
            } else {
                this._trailDefines[CC_USE_WORLD_SPACE] = false;
            }
            let mat: Material | null = ps.getMaterialInstance(1);
            if (mat === null && (!this._defaultTrailMat || !this._defaultTrailMat.passes.length)) {
                _matInsInfo.parent = builtinResMgr.get<Material>('default-trail-material');
                _matInsInfo.owner = this._particleSystem;
                _matInsInfo.subModelIdx = 1;
                this._defaultTrailMat = new MaterialInstance(_matInsInfo);
                _matInsInfo.parent = null!;
                _matInsInfo.owner = null!;
                _matInsInfo.subModelIdx = 0;
            }
            mat = mat || this._defaultTrailMat!;

            const matIns: MaterialInstance | null = ps.getMaterialInstance(1);
            if (matIns === null || matIns === undefined) {
                ps.setSharedMaterial(mat.parent, 1); // set material[1] as trail material for ui-mesh-renderer to use
                ps.setMaterialInstance(mat, 1);
            }

            const texture = mat.getProperty('mainTexture', 0) as Texture2D | null;
            if (texture && texture.isAlphaAtlas) {
                this._trailDefines[CC_USE_EMBEDDED_ALPHA] = true;
            }
            mat.recompileShaders(this._trailDefines);
            trailModule.updateMaterial();
        }
    }

    public setUseInstance (value: boolean): void {
        if (this._useInstance === value) {
            return;
        }
        this._useInstance = value;
        if (this._model) {
            this._model.useInstance = value;
            this._model.doDestroy();
        }
        this.updateRenderMode();
    }
}
