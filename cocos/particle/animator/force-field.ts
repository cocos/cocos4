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

import { ccclass, displayOrder, range, serializable, tooltip, type, visible } from 'cc.decorator';
import { ImageAsset } from '../../asset/assets/image-asset';
import { CCInteger, clamp01, Enum, Mat4, pseudoRandom, Vec2, Vec3 } from '../../core';
import { deserializeTag, SerializationInput } from '../../core/data';
import { ParticleModuleRandSeed, ParticleSpace } from '../enum';
import { Particle, ParticleModuleBase, PARTICLE_MODULE_NAME } from '../particle';
import { getParticlePadding } from '../particle-bounds';
import type { ParticleSystem } from '../particle-system';
import CurveRange, { Mode } from './curve-range';
import { ForceFieldVolume } from './force-field-volume';

export enum ForceFieldShape {
    Sphere,
    Hemisphere,
    Cylinder,
    Box,
}
Enum(ForceFieldShape);

// Attraction is a velocity blend per reference step. Keep the same response
// over elapsed time when the simulation runs at a different frame rate.
function blend (attraction: number, attenuation: number, dt: number): number {
    return 1 - (1 - clamp01(attraction) * attenuation) ** (dt * 60);
}

/** CPU particle forces evaluated in the selected field space. */
@ccclass('cc.ForceFieldModule')
export class ForceFieldModule extends ParticleModuleBase {
    @serializable
    private _enable = false;

    @displayOrder(0)
    public get enable (): boolean { return this._enable; }
    public set enable (value: boolean) {
        if (this._enable === value) return;
        this._enable = value;
        this.target?.enableModule(this.name, value, this);
    }

    @type(ParticleSpace)
    @serializable
    @tooltip('i18n:forceFieldModule.space')
    public space = ParticleSpace.Local;

    @serializable
    @tooltip('i18n:forceFieldModule.center')
    public center = new Vec3();

    @type(ForceFieldShape)
    @serializable
    @tooltip('i18n:forceFieldModule.shape')
    public shape = ForceFieldShape.Sphere;

    @serializable
    @range([0, Number.POSITIVE_INFINITY, 0.1])
    @tooltip('i18n:forceFieldModule.startRange')
    public startRange = 0;

    @serializable
    @range([0, Number.POSITIVE_INFINITY, 0.1])
    @tooltip('i18n:forceFieldModule.endRange')
    public endRange = 5;

    @serializable
    @visible(function isCylinder (this: ForceFieldModule) { return this.shape === ForceFieldShape.Cylinder; })
    @range([0, Number.POSITIVE_INFINITY, 0.1])
    @tooltip('i18n:forceFieldModule.length')
    public length = 10;

    @serializable
    @range([0, Number.POSITIVE_INFINITY, 0.1])
    @tooltip('i18n:forceFieldModule.falloff')
    public falloff = 1;

    @type(CurveRange)
    @serializable
    @tooltip('i18n:forceFieldModule.directionX')
    public directionX = new CurveRange();

    @type(CurveRange)
    @serializable
    @tooltip('i18n:forceFieldModule.directionY')
    public directionY = new CurveRange();

    @type(CurveRange)
    @serializable
    @tooltip('i18n:forceFieldModule.directionZ')
    public directionZ = new CurveRange();

    /** Positive gravity attracts particles to the focus surface. */
    @type(CurveRange)
    @serializable
    @tooltip('i18n:forceFieldModule.gravity')
    public gravity = new CurveRange();

    @serializable
    @range([0, 1, 0.01])
    @tooltip('i18n:forceFieldModule.gravityFocus')
    public gravityFocus = 0;

    @type(CurveRange)
    @serializable
    @tooltip('i18n:forceFieldModule.rotationSpeed')
    public rotationSpeed = new CurveRange();

    @type(CurveRange)
    @serializable
    @range([0, 1, 0.01])
    @tooltip('i18n:forceFieldModule.rotationAttraction')
    public rotationAttraction = new CurveRange();

    @serializable
    @range([0, 1, 0.01])
    @tooltip('i18n:forceFieldModule.rotationRandomness')
    public rotationRandomness = new Vec2();

    @type(CurveRange)
    @serializable
    @range([0, Number.POSITIVE_INFINITY, 0.01])
    @tooltip('i18n:forceFieldModule.drag')
    public drag = new CurveRange();

    @serializable
    @tooltip('i18n:forceFieldModule.multiplyDragByParticleSize')
    public multiplyDragByParticleSize = true;

    @serializable
    @tooltip('i18n:forceFieldModule.multiplyDragByParticleVelocity')
    public multiplyDragByParticleVelocity = true;

    /** A strip of XY slices, ordered by increasing Z, with signed XYZ vectors encoded in RGB. */
    @type(ImageAsset)
    @serializable
    @tooltip('i18n:forceFieldModule.volumeTexture')
    public volumeTexture: ImageAsset | null = null;

    @type(CCInteger)
    @serializable
    @range([1, Number.POSITIVE_INFINITY, 1])
    @tooltip('i18n:forceFieldModule.volumeDepth')
    public volumeDepth = 1;

    @type(CurveRange)
    @serializable
    @tooltip('i18n:forceFieldModule.vectorFieldSpeed')
    public vectorFieldSpeed = new CurveRange();

    @type(CurveRange)
    @serializable
    @range([0, 1, 0.01])
    @tooltip('i18n:forceFieldModule.vectorFieldAttraction')
    public vectorFieldAttraction = new CurveRange();

    /** Alias retained for spherical fields authored before shape support. */
    public get radius (): number { return this.endRange; }
    public set radius (value: number) { this.endRange = value; }

    /** Legacy strength uses positive values for repulsion. */
    public get strength (): number { return -this.gravity.constant; }
    public set strength (value: number) {
        this.gravity.mode = Mode.Constant;
        this.gravity.constant = -value;
    }

    /** @internal */
    public [deserializeTag] (input: SerializationInput): void {
        const radius = input.readProperty('radius');
        const strength = input.readProperty('strength');
        if (typeof radius === 'number') this.radius = radius;
        if (typeof strength === 'number') this.strength = strength;
        input.readThis();
    }

    public name = PARTICLE_MODULE_NAME.FORCE_FIELD;
    public needUpdate = true;
    private _toField = new Mat4();
    private _toSimulation = new Mat4();
    private _offset = new Vec3();
    private _initial = new Vec3();
    private _velocity = new Vec3();
    private _axis = new Vec3();
    private _targetVelocity = new Vec3();
    private _volume = new ForceFieldVolume();
    private _volumeReady = false;
    private _transform = false;
    private _valid = true;

    constructor () {
        super();
        this.gravity.constant = -1;
        this.vectorFieldSpeed.constant = 1;
    }

    /** @engineInternal */
    public get hasVolume (): boolean {
        return this.endRange > Math.max(0, this.startRange) && (this.shape !== ForceFieldShape.Cylinder || this.length > 0);
    }

    /** Additional world-space travel for different emission origins. */
    public getCullingPadding (out: Vec3, lifetime: number, worldTransform: Mat4, ps?: ParticleSystem): Vec3 {
        return getParticlePadding(out, lifetime, worldTransform, ps, this);
    }

    /** Convert positions and velocity changes using the particle simulation transform. */
    public update (space: number, worldTransform: Mat4): void {
        this._volumeReady = this._volume.update(this.vectorFieldAttraction.isZero() ? null : this.volumeTexture, this.volumeDepth);
        this._transform = (space === ParticleSpace.World) !== (this.space === ParticleSpace.World);
        this._valid = true;
        if (!this._transform) return;
        // Collapsed transforms cannot be inverted.
        this._valid = Math.abs(Mat4.determinant(worldTransform)) > 1e-12;
        if (!this._valid) return;
        if (space === ParticleSpace.World) {
            Mat4.copy(this._toSimulation, worldTransform);
            Mat4.invert(this._toField, worldTransform);
        } else {
            Mat4.copy(this._toField, worldTransform);
            Mat4.invert(this._toSimulation, worldTransform);
        }
    }

    public animate (p: Particle, dt: number): void {
        if (!this._enable || !this._valid || dt <= 0 || !this.hasVolume) return;
        const start = Math.max(0, this.startRange);
        const end = this.endRange;
        const offset = this._offset;
        if (this._transform) {
            Vec3.transformMat4(offset, p.position, this._toField);
        } else {
            Vec3.copy(offset, p.position);
        }
        Vec3.subtract(offset, offset, this.center);
        const distance = this._distance(offset);
        if (distance < start || distance >= end) return;
        const attenuation = ((end - distance) / (end - start)) ** Math.max(0, this.falloff);
        const age = p.startLifetime > 0 ? clamp01(1 - p.remainingLifetime / p.startLifetime) : 0;
        const rand = pseudoRandom(p.randomSeed);
        const velocity = this._velocity;
        const initial = this._initial;
        if (this._transform) {
            Vec3.transformMat4Normal(initial, p.velocity, this._toField);
        } else {
            initial.set(p.velocity);
        }

        velocity.set(this.directionX.evaluate(age, rand), this.directionY.evaluate(age, rand), this.directionZ.evaluate(age, rand));
        const gravity = this.gravity.evaluate(age, rand);
        if (gravity && distance > 1e-8) {
            // A cylinder focuses on its axis, a box on a concentric box.
            const radial = this._targetVelocity.set(offset);
            if (this.shape === ForceFieldShape.Cylinder) radial.y = 0;
            const sign = Math.sign(clamp01(this.gravityFocus) * end - distance);
            Vec3.scaleAndAdd(velocity, velocity, radial.normalize(), gravity * sign);
        }
        Vec3.scaleAndAdd(velocity, initial, velocity, dt * attenuation);

        const rotation = this.rotationAttraction.evaluate(age, rand);
        if (rotation > 0) {
            this._rotate(p.randomSeed, this.rotationSpeed.evaluate(age, rand), blend(rotation, attenuation, dt));
        }

        let drag = this.drag.evaluate(age, rand) * dt * attenuation;
        if (drag > 0) {
            if (this.multiplyDragByParticleSize) {
                drag *= Math.max(Math.abs(p.size.x), Math.abs(p.size.y), p.particleSystem?.startSize3D ? Math.abs(p.size.z) : 0);
            }
            // Integrate linear or quadratic drag without reversing at large dt.
            velocity.multiplyScalar(this.multiplyDragByParticleVelocity ? 1 / (1 + drag * velocity.length()) : Math.exp(-drag));
        }

        const attraction = this.vectorFieldAttraction.evaluate(age, rand);
        if (attraction > 0 && this._volumeReady) {
            const v = this.shape === ForceFieldShape.Cylinder ? 0.5 + offset.y / this.length : 0.5 + offset.y / (2 * end);
            const target = this._volume.sample(this._targetVelocity, 0.5 + offset.x / (2 * end), v, 0.5 + offset.z / (2 * end));
            target.multiplyScalar(this.vectorFieldSpeed.evaluate(age, rand));
            Vec3.lerp(velocity, velocity, target, blend(attraction, attenuation, dt));
        }

        // Keep any non-persistent component of ultimateVelocity intact.
        const delta = velocity.subtract(initial);
        if (this._transform) Vec3.transformMat4Normal(delta, delta, this._toSimulation);
        p.velocity.add(delta);
        p.ultimateVelocity.add(delta);
    }

    private _distance (offset: Vec3): number {
        const { x, y, z } = offset;
        switch (this.shape) {
        case ForceFieldShape.Box:
            return Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
        case ForceFieldShape.Cylinder:
            return Math.abs(y) < this.length * 0.5 ? Math.hypot(x, z) : Infinity;
        case ForceFieldShape.Hemisphere:
            return y < 0 ? Infinity : offset.length();
        default:
            return offset.length();
        }
    }

    private _rotate (seed: number, speed: number, attraction: number): void {
        // Use per-particle seeds so the axis stays fixed across frames.
        const axis = this._axis.set(0, 1, 0);
        const { x, y } = this.rotationRandomness;
        if (x || y) {
            const tiltX = (pseudoRandom(seed ^ ParticleModuleRandSeed.VELOCITY_X) - 0.5) * Math.PI * clamp01(x);
            const tiltZ = (pseudoRandom(seed ^ ParticleModuleRandSeed.VELOCITY_Z) - 0.5) * Math.PI * clamp01(y);
            axis.set(Math.sin(tiltX), Math.cos(tiltX) * Math.cos(tiltZ), Math.cos(tiltX) * Math.sin(tiltZ));
        }
        const target = Vec3.cross(this._targetVelocity, axis, this._offset);
        if (target.lengthSqr() <= 1e-16) return;
        target.normalize().multiplyScalar(speed);
        // Pull the velocity in the orbital plane toward the tangent, preserving axial motion.
        Vec3.scaleAndAdd(target, target, axis, Vec3.dot(axis, this._velocity));
        Vec3.lerp(this._velocity, this._velocity, target, attraction);
    }
}
