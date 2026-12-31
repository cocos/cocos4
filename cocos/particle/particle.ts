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

import { Color, Vec3, Mat4, Quat } from '../core';
import { ParticleSystem } from './particle-system';
import { ParticleSystemRendererBase } from './renderer/particle-system-renderer-base';

export class Particle {
    public static INDENTIFY_NEG_QUAT = 10;
    public static R2D = 180.0 / Math.PI;

    public particleSystem: ParticleSystem;
    public position: Vec3;
    public velocity: Vec3;
    public animatedVelocity: Vec3;
    public ultimateVelocity: Vec3;
    public velocityMultiplier = 1;
    // VelocityOvertime samples a fresh curve value each step. Keep its accumulated drag
    // separate so removing that value never leaves an opposing impulse in the base velocity.
    private _animatedVelocityScale = 1;
    private _limitDragScale = 1;
    private _velocitySampled = false;

    /** @internal A zero curve sample still counts as an active VelocityOvertime step. */
    public resetAnimatedVelocity (): void {
        if (!this._velocitySampled) {
            this._animatedVelocityScale = 1;
            this._limitDragScale = 1;
        }
        this._velocitySampled = false;
        this.animatedVelocity.set(0, 0, 0);
    }

    /** @internal */
    public composeVelocity (multiplier: number, sample?: Vec3): void {
        if (sample) {
            this._velocitySampled = true;
            this.animatedVelocity.add(sample);
        }
        this.velocityMultiplier = multiplier;
        Vec3.scaleAndAdd(this.ultimateVelocity, this.velocity, this.animatedVelocity, this._animatedVelocityScale);
        this.ultimateVelocity.multiplyScalar(multiplier);
    }

    /** @internal */
    public scaleVelocityByDrag (factor: number, moduleName?: string): void {
        if (this.velocityMultiplier === 0) return;
        this.velocity.multiplyScalar(factor);
        this._animatedVelocityScale *= factor;
        if (moduleName === PARTICLE_MODULE_NAME.LIMIT) this._limitDragScale *= factor;
        this.ultimateVelocity.multiplyScalar(factor);
    }

    /** @internal Vector attraction can counter field drag, but must preserve earlier LimitVelocity drag. */
    public blendBaseVelocity (target: Vec3, weight: number): void {
        Vec3.lerp(this.velocity, this.velocity, target, weight);
        this._animatedVelocityScale += (this._limitDragScale - this._animatedVelocityScale) * weight;
        this.composeVelocity(this.velocityMultiplier);
    }

    /** Add a force in base-velocity units after VelocityOvertime has applied its speed modifier. */
    public addBaseVelocity (delta: Vec3): void {
        this.velocity.add(delta);
        Vec3.scaleAndAdd(this.ultimateVelocity, this.ultimateVelocity, delta, this.velocityMultiplier);
    }

    /** Persist only the change to effective velocity, expressed in base-velocity units. */
    public setEffectiveVelocity (value: Vec3): void {
        if (this.velocityMultiplier !== 0) {
            this.velocity.x += (value.x - this.ultimateVelocity.x) / this.velocityMultiplier;
            this.velocity.y += (value.y - this.ultimateVelocity.y) / this.velocityMultiplier;
            this.velocity.z += (value.z - this.ultimateVelocity.z) / this.velocityMultiplier;
        }
        this.ultimateVelocity.set(value);
    }
    public angularVelocity: Vec3;
    public axisOfRotation: Vec3;
    public rotation: Vec3;
    public startEuler: Vec3;
    public startRotation: Quat;
    public startRotated: boolean;
    public deltaQuat: Quat;
    public deltaMat: Mat4;
    public localMat: Mat4;
    public startSize: Vec3;
    public size: Vec3;
    public startColor: Color;
    public color: Color;
    public randomSeed: number; // uint
    public remainingLifetime: number;
    public loopCount: number;
    public lastLoop: number;
    public trailDelay: number;
    public startLifetime: number;
    public emitAccumulator0: number;
    public emitAccumulator1: number;
    public frameIndex: number;
    public startRow: number;

    constructor (particleSystem: any) {
        this.particleSystem = particleSystem;
        this.position = new Vec3(0, 0, 0);
        this.velocity = new Vec3(0, 0, 0);
        this.animatedVelocity = new Vec3(0, 0, 0);
        this.ultimateVelocity = new Vec3(0, 0, 0);
        this.angularVelocity = new Vec3(0, 0, 0);
        this.axisOfRotation = new Vec3(0, 0, 0);
        this.rotation = new Vec3(0, 0, 0);
        this.startEuler = new Vec3(0, 0, 0);
        this.startRotation = new Quat();
        this.startRotated = false;
        this.deltaQuat = new Quat();
        this.deltaMat = new Mat4();
        this.localMat = new Mat4();
        this.startSize = new Vec3(0, 0, 0);
        this.size = new Vec3(0, 0, 0);
        this.startColor = Color.WHITE.clone();
        this.color = Color.WHITE.clone();
        this.randomSeed = 0; // uint
        this.remainingLifetime = 0.0;
        this.loopCount = 0;
        this.lastLoop = 0;
        this.trailDelay = 0;
        this.startLifetime = 0.0;
        this.emitAccumulator0 = 0.0;
        this.emitAccumulator1 = 0.0;
        this.frameIndex = 0.0;
        this.startRow = 0;
    }

    public reset (): void {
        this._velocitySampled = false;
        this.trailDelay = 0;
        this.resetAnimatedVelocity();
        this.rotation.set(0, 0, 0);
        this.startEuler.set(0, 0, 0);
        this.startRotation.set(0, 0, 0, 1);
        this.startRotated = false;
        this.deltaQuat.set(0, 0, 0, 1);
        this.deltaMat.identity();
        this.localMat.identity();
    }
}

export const PARTICLE_MODULE_NAME = {
    COLOR: 'colorModule',
    FORCE: 'forceModule',
    FORCE_FIELD: 'forceFieldModule',
    LIMIT: 'limitModule',
    ROTATION: 'rotationModule',
    SIZE: 'sizeModule',
    VELOCITY: 'velocityModule',
    TEXTURE: 'textureModule',
    NOISE: 'noiseModule',
};

export const PARTICLE_MODULE_ORDER = [
    'sizeModule',
    'colorModule',
    'forceModule',
    'velocityModule',
    'forceFieldModule',
    'limitModule',
    'rotationModule',
    'textureModule',
    'noiseModule',
];

export const PARTICLE_MODULE_PROPERTY = [
    '_colorOverLifetimeModule',
    '_shapeModule',
    '_sizeOvertimeModule',
    '_velocityOvertimeModule',
    '_forceOvertimeModule',
    '_forceFieldModule',
    '_limitVelocityOvertimeModule',
    '_rotationOvertimeModule',
    '_textureAnimationModule',
    '_noiseModule',
    '_trailModule',
];

export interface IParticleModule {
    target: ParticleSystemRendererBase | null;
    needUpdate: boolean;
    needAnimate: boolean;
    name: string;
    bindTarget (target: any): void;
    update (space: number, trans: Mat4): void;
    animate (p: Particle, dt?: number): void;
    get enable (): boolean;
    set enable (val: boolean);
}

export abstract class ParticleModuleBase implements IParticleModule {
    public abstract get enable(): boolean;
    public abstract set enable(val: boolean);

    public target: ParticleSystemRendererBase | null = null;
    public needUpdate = false;
    public needAnimate = true;

    public bindTarget (target: ParticleSystemRendererBase): void {
        this.target = target;
    }

    public update (space: number, trans: Mat4): void {}
    public abstract name: string;
    public abstract animate (p: Particle, dt?: number): void;
}
