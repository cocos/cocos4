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

import { IParticleModule, Particle, PARTICLE_MODULE_ORDER } from './particle';
import { Node } from '../scene-graph/node';
import { TransformBit } from '../scene-graph/node-enum';
import { ParticleRenderMode, ParticleSpace } from './enum';
import { approx, EPSILON, Mat4, pseudoRandom, Quat, randomRangeInt, Vec3, Vec4, geometry, bits } from '../core';
import { isCurveTwoValues, particleEmitZAxis } from './particle-general-function';
import { ParticleSystemRendererBase } from './renderer/particle-system-renderer-base';
import { Mesh } from '../3d';
import { ParticleSystem } from './particle-system';
import { director } from '../game/director';
import type { PhysicsSystem } from '../physics/framework/physics-system';
import { NoiseModule } from './animator/noise-module';

const _nodeMat = new Mat4();
const _nodeParentInv = new Mat4();
const _inverse = new Mat4();
const _start = new Vec3();
const _worldPosition = new Vec3();
const _extent = new Vec3();
const _edge = new Vec3();
const _nodeRol = new Quat();
const _nodeScale = new Vec3();

const _animModule = [
    '_colorOverLifetimeModule',
    '_sizeOvertimeModule',
    '_velocityOvertimeModule',
    '_forceOvertimeModule',
    '_forceFieldModule',
    '_noiseModule',
    '_limitVelocityOvertimeModule',
    '_rotationOvertimeModule',
    '_textureAnimationModule',
];

export class ParticleCuller {
    private _particleSystem: ParticleSystem;
    private _processor: ParticleSystemRendererBase;
    private _node: Node;
    private _particlesAll: Particle[];
    private _updateList: Map<string, IParticleModule> = new Map<string, IParticleModule>();
    private _animateList: Map<string, IParticleModule> = new Map<string, IParticleModule>();
    private _runAnimateList: IParticleModule[] = [];
    private _localMat: Mat4 = new Mat4();
    private _gravity: Vec4 = new Vec4();

    public minPos: Vec3 = new Vec3();
    public maxPos: Vec3 = new Vec3();

    private _nodePos: Vec3 = new Vec3();
    private _nodeSize: Vec3 = new Vec3();

    constructor (ps: ParticleSystem) {
        this._particleSystem = ps;
        this._processor = this._particleSystem.processor;
        this._node = ps.node;
        this._particlesAll = [];
        this._initModuleList();
    }

    private _updateBoundingNode (): void {
        this._nodeSize.set(this.maxPos.x - this.minPos.x, this.maxPos.y - this.minPos.y, this.maxPos.z - this.minPos.z);
        this._nodePos.set(this.minPos.x + this._nodeSize.x * 0.5, this.minPos.y + this._nodeSize.y * 0.5, this.minPos.z + this._nodeSize.z * 0.5);
    }

    public setBoundingBoxSize (halfExt: Vec3): void {
        this.maxPos.x = this._nodePos.x + halfExt.x;
        this.maxPos.y = this._nodePos.y + halfExt.y;
        this.maxPos.z = this._nodePos.z + halfExt.z;
        this.minPos.x = this._nodePos.x - halfExt.x;
        this.minPos.y = this._nodePos.y - halfExt.y;
        this.minPos.z = this._nodePos.z - halfExt.z;
        this._updateBoundingNode();
    }

    public setBoundingBoxCenter (px: number, py: number, pz: number): void {
        this.maxPos.x = px + this._nodeSize.x * 0.5;
        this.maxPos.y = py + this._nodeSize.y * 0.5;
        this.maxPos.z = pz + this._nodeSize.z * 0.5;
        this.minPos.x = px - this._nodeSize.x * 0.5;
        this.minPos.y = py - this._nodeSize.y * 0.5;
        this.minPos.z = pz - this._nodeSize.z * 0.5;
        this._updateBoundingNode();
    }

    private _initModuleList (): void {
        this._updateList.clear();
        this._animateList.clear();
        _animModule.forEach((val: string): void => {
            if ((val === '_forceFieldModule' || val === '_noiseModule') && this._particleSystem.renderer.useGPU) return;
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

    private _emit (count: number, dt: number, particleLst: Particle[]): void {
        const ps = this._particleSystem;
        const node = this._node;
        const loopDelta = (ps.time % ps.duration) / ps.duration; // loop delta value

        node.invalidateChildren(TransformBit.POSITION);
        if (ps.simulationSpace === ParticleSpace.World) {
            ps.getParticleWorldMatrix(_nodeMat);
            node.getWorldRotation(_nodeRol);
        }

        for (let i = 0; i < count; ++i) {
            const particle: Particle = new Particle(ps);
            particle.particleSystem = ps;
            particle.reset();

            const rand = pseudoRandom(randomRangeInt(0, bits.INT_MAX));

            if (ps._shapeModule && ps._shapeModule.enable) {
                ps._shapeModule.emit(particle);
            } else {
                Vec3.set(particle.position, 0, 0, 0);
                Vec3.copy(particle.velocity, particleEmitZAxis);
            }

            if (ps._textureAnimationModule && ps._textureAnimationModule.enable) {
                ps._textureAnimationModule.init(particle);
            }

            const curveStartSpeed = ps.startSpeed.evaluate(loopDelta, rand)!;
            Vec3.multiplyScalar(particle.velocity, particle.velocity, curveStartSpeed);

            if (ps.simulationSpace === ParticleSpace.World) {
                Vec3.transformMat4(particle.position, particle.position, _nodeMat);
                Vec3.transformQuat(particle.velocity, particle.velocity, _nodeRol);
            }

            Vec3.copy(particle.ultimateVelocity, particle.velocity);

            // apply startRotation.
            Vec3.set(particle.rotation, 0, 0, 0);

            // apply startSize.
            if (ps.startSize3D) {
                Vec3.set(
                    particle.startSize,
                    ps.startSizeX.evaluate(loopDelta, rand)!,
                    ps.startSizeY.evaluate(loopDelta, rand)!,
                    ps.startSizeZ.evaluate(loopDelta, rand)!,
                );
            } else {
                Vec3.set(particle.startSize, ps.startSizeX.evaluate(loopDelta, rand)!, 1, 1);
                particle.startSize.y = particle.startSize.x;
            }
            Vec3.copy(particle.size, particle.startSize);

            // apply startLifetime.
            particle.startLifetime = ps.startLifetime.evaluate(loopDelta, rand)! + dt;
            particle.remainingLifetime = particle.startLifetime;

            particle.randomSeed = randomRangeInt(0, 233280);
            particleLst.push(particle);
        }
    }

    private _updateParticles (step: number, particleLst: Particle[], clampLifetime = false): void {
        const ps = this._particleSystem;
        ps.getParticleWorldMatrix(_nodeMat);

        switch (ps.scaleSpace) {
        case ParticleSpace.Local:
            ps.node.getScale(_nodeScale);
            break;
        case ParticleSpace.World:
            ps.node.getWorldScale(_nodeScale);
            break;
        default:
            break;
        }

        const cpu = !ps.renderer.useGPU;
        if (cpu) this._updateList.forEach((module) => module.update(ps.simulationSpace, _nodeMat));
        const collision = ps.collisionModule;
        const local = ps.simulationSpace !== ParticleSpace.World;
        const collide = cpu && step > 0 && collision.enable && (collision.usePlane || collision.useColliders)
            && (!local || Mat4.determinant(_nodeMat) !== 0);
        if (collide) {
            collision.prepare();
            if (local) Mat4.invert(_inverse, _nodeMat);
        }
        const physics = collide && collision.useColliders ? director.getSystem('PHYSICS') as PhysicsSystem | undefined : undefined;
        if (ps.simulationSpace === ParticleSpace.Local) {
            const r: Quat = ps.node.getRotation();
            Mat4.fromQuat(this._localMat, r);
            this._localMat.transpose(); // just consider rotation, use transpose as invert
        }

        if (ps.node.parent) {
            Mat4.fromQuat(_nodeParentInv, ps.node.parent.worldRotation);
            _nodeParentInv.transpose();
        }

        for (let i = 0; i < particleLst.length; ++i) {
            const p: Particle = particleLst[i];
            const dt = clampLifetime ? Math.min(step, p.remainingLifetime) : step;
            p.remainingLifetime -= dt;
            Vec3.set(p.animatedVelocity, 0, 0, 0);

            // apply gravity when both the mode is not Constant and the value is not 0.
            const useGravity = !ps.gravityModifier.isZero();
            if (useGravity) {
                const rand = isCurveTwoValues(ps.gravityModifier) ? pseudoRandom(p.randomSeed) : 0;
                if (ps.simulationSpace === ParticleSpace.Local) {
                    const gravityFactor = -ps.gravityModifier.evaluate(1 - p.remainingLifetime / p.startLifetime, rand)! * 9.8 * dt;
                    this._gravity.x = 0.0;
                    this._gravity.y = gravityFactor;
                    this._gravity.z = 0.0;
                    this._gravity.w = 1.0;
                    if (!approx(gravityFactor, 0.0, EPSILON)) {
                        if (ps.node.parent) {
                            this._gravity = this._gravity.transformMat4(_nodeParentInv);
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
            if (collide) _start.set(p.position);

            this._runAnimateList.forEach((value: IParticleModule): void => {
                if (cpu && dt === 0 && value.name !== 'sizeModule') return;
                if (value instanceof NoiseModule) {
                    value.animate(p, dt, ps.time + (p.startLifetime - p.remainingLifetime));
                } else {
                    value.animate(p, dt);
                }
            });

            if (collide) {
                collision.move(p, dt, local ? _nodeMat : null, _inverse, physics, _start, this._includePosition);
            } else {
                Vec3.scaleAndAdd(p.position, p.position, p.ultimateVelocity, dt);
            }
            _worldPosition.set(p.position);
            if (local) Vec3.transformMat4(_worldPosition, _worldPosition, _nodeMat);
            this._includePosition(p, _worldPosition);
        }
    }

    private _meshExtent = 1;

    private readonly _includePosition = (p: Particle, position: Vec3): void => {
        Vec3.multiply(_extent, _nodeScale, p.size);
        _extent.set(Math.abs(_extent.x), Math.abs(_extent.y), Math.abs(_extent.z));
        _extent.multiplyScalar(this._meshExtent);
        Vec3.min(this.minPos, this.minPos, Vec3.subtract(_edge, position, _extent));
        Vec3.max(this.maxPos, this.maxPos, Vec3.add(_edge, position, _extent));
    };

    private _resetBounds (): void {
        this.minPos.set(Infinity, Infinity, Infinity);
        this.maxPos.set(-Infinity, -Infinity, -Infinity);
        this._meshExtent = 1;
        if (this._processor.getInfo()!.renderMode === ParticleRenderMode.Mesh) {
            const mesh: Mesh | null = this._processor.getInfo().mesh;
            if (mesh && mesh.struct.minPosition && mesh.struct.maxPosition) {
                const meshAABB: geometry.AABB = new geometry.AABB();
                geometry.AABB.fromPoints(meshAABB, mesh.struct.minPosition, mesh.struct.maxPosition);
                const meshMax = Math.max(meshAABB.halfExtents.x, meshAABB.halfExtents.y, meshAABB.halfExtents.z);
                this._meshExtent = meshMax;
            }
        }

        if (!this._particlesAll.length) {
            this.minPos.set(this._node.worldPosition);
            this.maxPos.set(this.minPos);
        }
    }

    public calculatePositions (ancestors = new Set<ParticleSystem>()): void {
        this.clear();
        this._processor = this._particleSystem.processor;
        this._initModuleList();
        this._emit(this._particleSystem.capacity, 0, this._particlesAll);
        const rand = isCurveTwoValues(this._particleSystem.startLifetime) ? pseudoRandom(randomRangeInt(0, bits.INT_MAX)) : 0;
        this._resetBounds();
        this._updateParticles(0, this._particlesAll);
        const ps = this._particleSystem;
        if (!ps.renderer.useGPU && (ps.collisionModule.enable || this._runAnimateList.length || !ps.gravityModifier.isZero())) {
            // Spatial forces depend on the path, not just the emitter position. Sample the
            // whole lifetime, including intermediate extrema and each particle's own lifetime.
            let alive = this._particlesAll.filter((p): boolean => p.remainingLifetime > 0 && Number.isFinite(p.remainingLifetime));
            while (alive.length > 0) {
                this._updateParticles(1 / 60, alive, true);
                alive = alive.filter((p): boolean => p.remainingLifetime > 0);
            }
        } else {
            this._updateParticles(this._particleSystem.startLifetime.evaluate(0, rand), this._particlesAll);
        }
        const field = ps._forceFieldModule;
        if (ancestors.size && field?.enable && !ps.renderer.useGPU) {
            // The parent may trigger this system anywhere in its envelope.
            const lifetime = this._particlesAll.reduce((max, p) => Math.max(max, p.startLifetime), Math.max(0, ps.startLifetime.getMax()));
            const padding = field.getCullingPadding(new Vec3(), lifetime, ps.getParticleWorldMatrix(_nodeMat));
            this.minPos.subtract(padding);
            this.maxPos.add(padding);
        }
        if (!ps.renderer.useGPU && ps.subEmitters.length) {
            // Each child can start anywhere in the parent's sampled envelope.
            // Combine sibling envelopes independently, relative to their own emitter origins.
            const parentMin = this.minPos.clone();
            const parentMax = this.maxPos.clone();
            ancestors.add(ps);
            const sampled = new Set<ParticleSystem>();
            for (const entry of ps.subEmitters) {
                const target = entry?.emitter?.getComponent(ParticleSystem);
                if (!target?.processor || target.renderer.useGPU || !(entry.count >= 1) || !(entry.triggerProbability > 0)
                    || ancestors.has(target) || sampled.has(target)) continue;
                sampled.add(target);
                const child = new ParticleCuller(target);
                child.calculatePositions(ancestors);
                const origin = target.node.worldPosition;
                child.minPos.subtract(origin).add(parentMin);
                child.maxPos.subtract(origin).add(parentMax);
                Vec3.min(this.minPos, this.minPos, child.minPos);
                Vec3.max(this.maxPos, this.maxPos, child.maxPos);
            }
            ancestors.delete(ps);
        }
        this._updateBoundingNode();
    }

    public clear (): void {
        this._particlesAll.length = 0;
    }

    public destroy (): void {

    }
}
