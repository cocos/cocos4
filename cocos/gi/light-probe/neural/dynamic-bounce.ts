/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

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

import { MeshRenderer } from '../../../3d/framework/mesh-renderer';
import { DirectionalLight } from '../../../3d/lights/directional-light-component';
import { clamp01, Vec3, Vec4 } from '../../../core';
import { MobilityMode } from '../../../scene-graph/node-enum';
import type { Node } from '../../../scene-graph/node';
import { SH } from '../sh';
import { lightKind, sampleLight } from '../runtime/light-sources';
import type { ProbeLight } from '../runtime/light-sources';
import { isNeuralProbeTrainingMaterial } from '../receivers/material';
import type { ProbeBounds, ProbeLightKind, ProbePoint, ProbeSpotAperture } from './types';

export interface DynamicProbeBounceStats {
    movableRenderers: number;
    activeProbes: number;
    testedProbes: number;
    updatedProbes: number;
    peakTestedProbes: number;
    peakUpdatedProbes: number;
    updateMs: number;
}

export interface DynamicProbeBounce {
    readonly coefficients: Float32Array;
    readonly stats: DynamicProbeBounceStats;
    update(root: Node, lights: readonly ProbeLight[], intensity: number, lightScale?: (light: ProbeLight) => number,
        matchSceneExposure?: boolean): readonly number[];
    clear(): readonly number[];
}

interface Reflector {
    center: Vec3;
    radius: number;
    albedo: ProbePoint;
    metallic: number;
    roughness: number;
}

interface BounceLight {
    kind: ProbeLightKind;
    input: number[];
    tint: ProbePoint;
    range: number;
    aperture?: ProbeSpotAperture;
}

interface CachedReflector {
    reflector: Reflector;
    transport: Map<number, Float32Array>;
}

const coefficientCount = 27;
const maxReflectors = 8;
const maxProbesPerReflector = 12;
const maxLightsPerReflector = 4;
const rescanIntervalMs = 250;
const minimumRadius = 0.02;
const unbounded: ProbeBounds = { min: [-Infinity, -Infinity, -Infinity], max: [Infinity, Infinity, Infinity] };
const diffuseSHGains = [Math.PI, 2 * Math.PI / 3, 2 * Math.PI / 3, 2 * Math.PI / 3, Math.PI / 4,
    Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4];
const unchanged: readonly number[] = [];

function equalValues (a: readonly number[], b: readonly number[]): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameReflector (a: Reflector, b: Reflector): boolean {
    return a.center.equals(b.center) && a.radius === b.radius && a.metallic === b.metallic
        && a.roughness === b.roughness && equalValues(a.albedo, b.albedo);
}

function sameLights (a: readonly BounceLight[], b: readonly BounceLight[]): boolean {
    return a.length === b.length && a.every((light, index) => {
        const other = b[index];
        return light.kind === other.kind && light.range === other.range
            && light.aperture?.radiusSquared === other.aperture?.radiusSquared
            && equalValues(light.input, other.input) && equalValues(light.tint, other.tint);
    });
}

function nearestProbeSpacing (probes: readonly Vec3[]): number {
    if (probes.length < 2) return 0;
    const nearest = probes.map((position, index) => {
        let distance = Infinity;
        for (let other = 0; other < probes.length; ++other) {
            if (other !== index) distance = Math.min(distance, Vec3.squaredDistance(position, probes[other]));
        }
        return Math.sqrt(distance);
    });
    nearest.sort((a, b) => a - b);
    return nearest[Math.floor(nearest.length / 2)];
}

class BounceTransport implements DynamicProbeBounce {
    public readonly coefficients: Float32Array;
    public readonly stats: DynamicProbeBounceStats = {
        movableRenderers: 0,
        activeProbes: 0,
        testedProbes: 0,
        updatedProbes: 0,
        peakTestedProbes: 0,
        peakUpdatedProbes: 0,
        updateMs: 0,
    };

    private readonly _positions: Vec3[];
    private readonly _probeSpacing: number;
    private readonly _reflectors = new Map<MeshRenderer, CachedReflector>();
    private readonly _activeProbes = new Set<number>();
    private readonly _sum = new Float32Array(coefficientCount);
    private readonly _center = new Vec3();
    private readonly _uniform = new Vec4();
    private readonly _lightDirection = new Vec3();
    private readonly _receiveDirection = new Vec3();
    private readonly _normal = new Vec3();
    private readonly _patch = new Vec3();
    private readonly _rgb = new Vec3();
    private _root: Node | null = null;
    private _nextScan = 0;
    private _candidates: MeshRenderer[] = [];
    private _lights: BounceLight[] = [];

    constructor (positions: readonly ProbePoint[]) {
        this.coefficients = new Float32Array(positions.length * coefficientCount);
        this._positions = positions.map(([x, y, z]) => new Vec3(x, y, z));
        this._probeSpacing = nearestProbeSpacing(this._positions);
    }

    public update (
        root: Node,
        lights: readonly ProbeLight[],
        intensity: number,
        lightScale?: (light: ProbeLight) => number,
        matchSceneExposure = false,
    ): readonly number[] {
        const started = performance.now();
        if (root !== this._root || started >= this._nextScan) {
            this._root = root;
            this._nextScan = started + rescanIntervalMs;
            this._candidates = this._findMovableRenderers(root);
        }

        const currentLights: BounceLight[] = [];
        for (const light of lights) {
            const lightSample = sampleLight(light, unbounded, intensity * (lightScale?.(light) ?? 1), true, matchSceneExposure);
            if (lightSample) {
                currentLights.push({
                    ...lightSample,
                    kind: lightKind(light),
                    range: light instanceof DirectionalLight ? Infinity : light.range,
                });
            }
        }
        const lightsDirty = !sameLights(this._lights, currentLights);
        this._lights = currentLights;
        const dirty = new Set<number>();
        const visible = new Set<MeshRenderer>();
        this.stats.testedProbes = 0;
        // Distance and energy bounds keep the cost local even when a scene has many Movable nodes.
        for (const renderer of this._candidates) {
            if (visible.size === maxReflectors) break;
            const reflector = this._readReflector(renderer);
            if (!reflector) continue;
            const support = this._supportRadius(reflector.radius);
            if (!this._positions.some((position) => Vec3.squaredDistance(reflector.center, position) < support ** 2)) continue;
            visible.add(renderer);
            const old = this._reflectors.get(renderer);
            if (old && !lightsDirty && sameReflector(reflector, old.reflector)) continue;
            if (old) for (const index of old.transport.keys()) dirty.add(index);
            const transport = this._evaluate(reflector, support);
            this._reflectors.set(renderer, { reflector, transport });
            for (const index of transport.keys()) dirty.add(index);
        }
        for (const [renderer, cached] of this._reflectors) {
            if (visible.has(renderer)) continue;
            for (const index of cached.transport.keys()) dirty.add(index);
            this._reflectors.delete(renderer);
        }

        const updated: number[] = [];
        for (const index of dirty) {
            const offset = index * coefficientCount;
            this._sum.fill(0);
            this._activeProbes.delete(index);
            for (const { transport } of this._reflectors.values()) {
                const contribution = transport.get(index);
                if (!contribution) continue;
                this._activeProbes.add(index);
                for (let i = 0; i < coefficientCount; ++i) this._sum[i] += contribution[i];
            }
            if (this._sum.some((value, i) => value !== this.coefficients[offset + i])) {
                this.coefficients.set(this._sum, offset);
                updated.push(index);
            }
        }

        this.stats.movableRenderers = visible.size;
        this.stats.activeProbes = this._activeProbes.size;
        this.stats.updatedProbes = updated.length;
        this.stats.peakTestedProbes = Math.max(this.stats.peakTestedProbes, this.stats.testedProbes);
        this.stats.peakUpdatedProbes = Math.max(this.stats.peakUpdatedProbes, updated.length);
        this.stats.updateMs = performance.now() - started;
        return updated.length ? updated : unchanged;
    }

    public clear (): readonly number[] {
        const dirty = Array.from(this._activeProbes);
        for (const index of dirty) this.coefficients.fill(0, index * coefficientCount, (index + 1) * coefficientCount);
        this._activeProbes.clear();
        this._reflectors.clear();
        this._candidates = [];
        this._lights = [];
        this._root = null;
        this.stats.movableRenderers = 0;
        this.stats.activeProbes = 0;
        this.stats.testedProbes = 0;
        this.stats.updatedProbes = dirty.length;
        this.stats.updateMs = 0;
        return dirty;
    }

    private _findMovableRenderers (root: Node): MeshRenderer[] {
        const candidates: MeshRenderer[] = [];
        const pending = [root];
        while (pending.length) {
            const node = pending.pop()!;
            if (!node.isValid) continue;
            if (node.mobility === MobilityMode.Movable) {
                for (const component of node.components) {
                    if (component instanceof MeshRenderer) candidates.push(component);
                }
            }
            for (const child of node.children) pending.push(child);
        }
        return candidates;
    }

    private _readReflector (renderer: MeshRenderer): Reflector | null {
        if (!renderer.isValid || !renderer.enabledInHierarchy || renderer.node.mobility !== MobilityMode.Movable) return null;
        const model = renderer.model;
        const bounds = model?.modelBounds;
        if (!bounds) return null;
        // Transform a sphere inscribed in the local bounds so rolling a ball does not change its radius.
        const transform = model?.transform ?? renderer.node;
        const center = Vec3.transformMat4(this._center, bounds.center, transform.worldMatrix);
        const { halfExtents } = bounds;
        const scale = transform.worldScale;
        const radius = Math.min(halfExtents.x, halfExtents.y, halfExtents.z) * Math.min(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z));
        if (!(radius >= minimumRadius) || !Number.isFinite(radius)
            || !Number.isFinite(center.x) || !Number.isFinite(center.y) || !Number.isFinite(center.z)) return null;
        for (let i = 0; i < (renderer.mesh?.renderingSubMeshes.length ?? 0); ++i) {
            const material = renderer.getRenderMaterial(i);
            const pass = material?.passes[0];
            if (!isNeuralProbeTrainingMaterial(material) || !pass
                || pass.defines.USE_ALPHA_TEST || pass.blendState.targets.some((target) => target.blend)) continue;
            const albedo = pass.getHandle('albedo');
            const scale = pass.getHandle('albedoScaleAndCutoff');
            const pbr = pass.getHandle('pbrParams');
            if (!albedo || !scale || !pbr) continue;
            const { x, y, z } = pass.getUniform(albedo, this._uniform);
            const { x: sx, y: sy, z: sz } = pass.getUniform(scale, this._uniform);
            const { y: roughness, z: metallic } = pass.getUniform(pbr, this._uniform);
            const color: ProbePoint = [clamp01(x * sx), clamp01(y * sy), clamp01(z * sz)];
            if (color.every(Number.isFinite) && Number.isFinite(roughness) && Number.isFinite(metallic)) {
                return { center: center.clone(), radius, albedo: color, metallic: clamp01(metallic), roughness: clamp01(roughness) };
            }
        }
        return null;
    }

    private _supportRadius (radius: number): number {
        // Give a small reflector enough support to affect a sparsely spaced probe lattice.
        return Math.max(radius * 4, this._probeSpacing * 1.65);
    }

    private _evaluate (reflector: Reflector, support: number): Map<number, Float32Array> {
        const transport = new Map<number, Float32Array>();
        if (!this._lights.length) return transport;
        const supportSquared = support * support;
        const candidates: { index: number; distance: number }[] = [];
        for (let index = 0; index < this._positions.length; ++index) {
            const distance = Vec3.squaredDistance(reflector.center, this._positions[index]);
            if (distance > reflector.radius * reflector.radius && distance < supportSquared) candidates.push({ index, distance });
        }
        candidates.sort((a, b) => a.distance - b.distance);
        const lights = this._localLights(reflector);
        if (!lights.length) return transport;
        for (const { index, distance } of candidates.slice(0, maxProbesPerReflector)) {
            ++this.stats.testedProbes;
            const taper = (1 - distance / supportSquared) ** 2;
            let coefficients: Float32Array | null = null;
            for (const light of lights) {
                const energy = this._sampleReflection(reflector, this._positions[index], light);
                if (!(energy > 0) || !Number.isFinite(energy)) continue;
                coefficients ??= new Float32Array(coefficientCount);
                // Project the patch direction into cosine-convolved SH, with roughness softening higher bands.
                const spread = 1 - reflector.roughness * reflector.roughness * 0.5;
                for (let basis = 0; basis < diffuseSHGains.length; ++basis) {
                    const attenuation = basis === 0 ? 1 : (basis < 4 ? spread : spread * spread);
                    const gain = energy * taper * attenuation * diffuseSHGains[basis] * SH.evaluateBasis(basis, this._receiveDirection);
                    coefficients[basis * 3] += gain * this._rgb.x;
                    coefficients[basis * 3 + 1] += gain * this._rgb.y;
                    coefficients[basis * 3 + 2] += gain * this._rgb.z;
                }
            }
            if (coefficients?.every(Number.isFinite) && (coefficients[0] > 1e-8 || coefficients[1] > 1e-8 || coefficients[2] > 1e-8)) {
                transport.set(index, coefficients);
            }
        }
        return transport;
    }

    private _localLights (reflector: Reflector): BounceLight[] {
        const { center, radius } = reflector;
        const candidates: { light: BounceLight; strength: number }[] = [];
        for (const light of this._lights) {
            const distance = light.kind === 'directional' ? 0
                : Vec3.squaredDistance(center, this._lightDirection.set(light.input[0], light.input[1], light.input[2]));
            if (distance > (light.range + radius) ** 2) continue;
            const strength = Math.max(...light.tint) / (light.kind === 'directional' ? 1 : Math.max(radius * radius, distance));
            candidates.push({ light, strength });
        }
        candidates.sort((a, b) => b.strength - a.strength);
        return candidates.slice(0, maxLightsPerReflector).map(({ light }) => light);
    }

    private _sampleReflection (reflector: Reflector, probe: Vec3, light: BounceLight): number {
        const { center, radius, metallic, albedo } = reflector;
        const local = light.kind !== 'directional';
        const [x, y, z] = light.input;
        const toLight = this._lightDirection.set(local ? x - center.x : -x, local ? y - center.y : -y, local ? z - center.z : -z);
        if (local && toLight.lengthSqr() <= radius * radius) return 0;
        toLight.normalize();
        const toProbe = Vec3.subtract(this._receiveDirection, probe, center).normalize();
        // A sphere's specular normal is the bisector of the directions to light and receiver.
        const normal = Vec3.add(this._normal, toLight, toProbe);
        if (normal.lengthSqr() < 1e-8) return 0;
        normal.normalize();
        const patch = Vec3.scaleAndAdd(this._patch, center, normal, radius);
        let attenuation = 1;
        if (local) {
            toLight.set(x - patch.x, y - patch.y, z - patch.z);
            const distanceSquared = toLight.lengthSqr();
            if (distanceSquared >= light.range * light.range || distanceSquared < 1e-8) return 0;
            toLight.normalize();
            attenuation = (1 - distanceSquared / (light.range * light.range)) ** 2 / Math.max(distanceSquared, radius * radius);
            if (light.kind === 'spot') {
                const [, , , fx, fy, fz, cutoff, coneStrength] = light.input;
                const alignment = -(toLight.x * fx + toLight.y * fy + toLight.z * fz);
                if (alignment <= cutoff) return 0;
                // Match spotConeWeight in the static geometry worker, including its soft edge.
                const inner = (1 - coneStrength) * Math.max(alignment, 0.01) + coneStrength;
                const cone = clamp01((alignment - cutoff) / Math.max(0.001, inner - cutoff));
                if (light.aperture) {
                    const fade = 1 - (distanceSquared / (light.range * light.range)) ** 2;
                    const effectiveDistance = Math.max(distanceSquared + light.aperture.radiusSquared, radius * radius);
                    attenuation = light.aperture.normalization * fade * fade / effectiveDistance;
                }
                attenuation *= cone * cone;
            }
        }
        Vec3.subtract(toProbe, probe, patch);
        const distanceSquared = toProbe.lengthSqr();
        if (distanceSquared < 1e-8) return 0;
        toProbe.normalize();
        const incident = Vec3.dot(normal, toLight);
        const outgoing = Vec3.dot(normal, toProbe);
        if (incident <= 0 || outgoing <= 0) return 0;
        toProbe.negative();

        // The spherical patch approximates integrated reflected flux. Keep the projected solid angle finite at close range.
        const grazing = (1 - clamp01(incident)) ** 5;
        const diffuse = (1 - metallic) * 0.25;
        this._rgb.set(
            light.tint[0] * this._reflectance(albedo[0], metallic, grazing, diffuse),
            light.tint[1] * this._reflectance(albedo[1], metallic, grazing, diffuse),
            light.tint[2] * this._reflectance(albedo[2], metallic, grazing, diffuse),
        );
        return attenuation * incident * outgoing * radius * radius / Math.max(distanceSquared, radius * radius);
    }

    private _reflectance (albedo: number, metallic: number, grazing: number, diffuse: number): number {
        const specular = 0.04 * (1 - metallic) + albedo * metallic;
        return clamp01(specular + (1 - specular) * grazing + diffuse * albedo);
    }
}

/** A bounded single-bounce approximation, kept separate from the fitted static field. */
export function createDynamicProbeBounce (positions: readonly ProbePoint[]): DynamicProbeBounce {
    return new BounceTransport(positions);
}
