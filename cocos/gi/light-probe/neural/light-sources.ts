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

import { DirectionalLight } from '../../../3d/lights/directional-light-component';
import { Light } from '../../../3d/lights/light-component';
import { PointLight } from '../../../3d/lights/point-light-component';
import { SphereLight } from '../../../3d/lights/sphere-light-component';
import { SpotLight } from '../../../3d/lights/spot-light-component';
import { clamp01, Quat, toRadian, Vec3 } from '../../../core';
import { srgbToLinear } from '../../../core/math/color';
import { Camera } from '../../../render-scene/scene/camera';
import { ColorTemperatureToRGB, nt2lm } from '../../../render-scene/scene/light';
import { getPipelineSceneData } from '../../../rendering/pipeline-scene-data-utils';
import type { Scene } from '../../../scene-graph/scene';
import type { ProbeBounds, ProbeLightKind, ProbeLightTrainingPath, ProbePoint, ProbeSpotAperture } from './types';

export type ProbeLight = DirectionalLight | PointLight | SphereLight | SpotLight;

export function isProbeLight (light: Light | null): light is ProbeLight {
    return light instanceof SphereLight || light instanceof PointLight || light instanceof SpotLight || light instanceof DirectionalLight;
}

/** Share discovery rules across all solvers. Explicit bindings never require a scene scan. */
export class ProbeLightSources {
    private scene: Scene | null = null;
    private discovered: Light[] = [];
    private nextDiscovery = 0;

    public reset (): void {
        this.scene = null;
        this.discovered = [];
        this.nextDiscovery = 0;
    }

    public collect (scene: Scene | null, configured: readonly (Light | null)[], legacy?: Light | null): ProbeLight[] {
        if (!scene) return [];
        if (configured.length) {
            const result = new Set<ProbeLight>();
            for (const light of configured) {
                if (isProbeLight(light) && light.isValid && light.node.scene === scene) result.add(light);
            }
            return Array.from(result);
        }
        if (legacy) return isProbeLight(legacy) && legacy.isValid && legacy.node.scene === scene ? [legacy] : [];
        const now = performance.now();
        if (this.scene !== scene || now >= this.nextDiscovery) {
            this.scene = scene;
            this.nextDiscovery = now + 250;
            this.discovered = scene.getComponentsInChildren(Light);
        }
        // Ignore lights detached between two discovery scans.
        return this.discovered.filter((light): light is ProbeLight => isProbeLight(light) && light.isValid && light.node.scene === scene);
    }
}

export function lightKind (light: ProbeLight): ProbeLightKind {
    if (light instanceof SpotLight) return 'spot';
    if (light instanceof DirectionalLight) return 'directional';
    return 'omni';
}

const temperature = new Vec3();
const direction = new Vec3();

/** Sample a path of authored world-space light positions and orientations. */
export function sampleTrainingLightPath (
    lights: readonly ProbeLight[],
    waypoints: ReadonlyArray<{ worldPosition: Readonly<Vec3>; worldRotation: Readonly<Quat> }>,
    bounds: ProbeBounds,
): ProbeLightTrainingPath {
    const result = new Map<ProbeLightKind, number[][]>();
    if (!waypoints.length) return result;

    const spotProfiles = new Map<string, number[]>();
    let hasOmni = false;
    let hasDirectional = false;
    for (const light of lights) {
        if (light.baked) continue;
        if (light instanceof SpotLight) {
            const params = [clamp01(Math.cos(toRadian(light.spotAngle * 0.5))), clamp01(light.angleAttenuationStrength)];
            spotProfiles.set(params.join(','), params);
        } else if (light instanceof DirectionalLight) hasDirectional = true;
        else hasOmni = true;
    }

    const spacing = Math.min(...bounds.max.map((value, i) => value - bounds.min[i])) / 24;
    const position = new Vec3();
    const rotation = new Quat();
    const forward = new Vec3();
    const profiles = Array.from(spotProfiles.values());
    const add = (kind: ProbeLightKind, pose: number[]): void => {
        if (!pose.every(Number.isFinite)) return;
        const samples = result.get(kind) ?? [];
        if (!result.has(kind)) result.set(kind, samples);
        if (samples.length < 512) samples.push(pose);
    };
    const sample = (): void => {
        const xyz = [position.x, position.y, position.z];
        const inside = xyz.every((value, i) => value >= bounds.min[i] && value <= bounds.max[i]);
        if (inside && hasOmni) add('omni', xyz);
        if (hasDirectional || (inside && profiles.length)) {
            Vec3.transformQuat(forward, Vec3.FORWARD, rotation).normalize();
            const axis = [forward.x, forward.y, forward.z];
            if (hasDirectional) add('directional', axis);
            if (inside) for (const params of profiles) add('spot', [...xyz, ...axis, ...params]);
        }
    };

    // Distribute the finite path budget over all segments. Sampling rotation also
    // covers lights turning in place, where a distance-only rule produces one pose.
    const refinements = waypoints.slice(1).map((end, i) => {
        const start = waypoints[i];
        const distance = hasOmni || profiles.length ? Vec3.distance(start.worldPosition, end.worldPosition) : 0;
        const angle = hasDirectional || profiles.length ? Quat.angle(start.worldRotation, end.worldRotation) : 0;
        return Math.max(1, Math.ceil(distance / spacing), Math.ceil(angle / toRadian(5)));
    });
    const weight = refinements.reduce((sum, steps) => sum + steps, 0);
    const budget = Math.max(1, Math.floor(512 / Math.max(1, profiles.length)) - waypoints.length);
    Vec3.copy(position, waypoints[0].worldPosition);
    Quat.copy(rotation, waypoints[0].worldRotation);
    sample();
    for (const [i, steps] of refinements.entries()) {
        const count = 1 + Math.floor(Math.min(steps - 1, (budget * steps) / weight));
        const a = waypoints[i];
        const b = waypoints[i + 1];
        for (let step = 1; step <= count; ++step) {
            const t = step / count;
            Vec3.lerp(position, a.worldPosition, b.worldPosition, t);
            Quat.slerp(rotation, a.worldRotation, b.worldRotation, t);
            sample();
        }
    }
    return result;
}

export interface ProbeLightSample {
    input: number[];
    tint: ProbePoint;
    range?: number;
    outsideModel?: boolean;
    aperture?: ProbeSpotAperture;
}

/**
 * The stored SH and local transport weights assume unit on-axis intensity.
 * A cone covers (1 - cos(halfAngle)) / 2 of a sphere. Average the finite
 * aperture factor d²/(d² + r²/fraction) over the usable throw, since a
 * precomputed response no longer contains individual path distances.
 */
export function probeSpotFluxGain (cosOuter: number, radius: number, range: number): number {
    if (!(range > 0) || !Number.isFinite(radius) || !Number.isFinite(cosOuter)) return 0;
    const fraction = Math.max(0.0001, (1 - clamp01(cosOuter)) * 0.5);
    const ratio = Math.abs(radius) / (range * Math.sqrt(fraction));
    if (ratio > 100) return 1 / (3 * ratio * ratio * fraction);
    return (1 - ratio * Math.atan2(1, ratio)) / fraction;
}

/**
 * Recover 1 / (radius² + fraction * d²) at each transport sample. Dense
 * models and custom consumers only have aggregate SH, so retain their
 * range-averaged gain in the tint and cancel it once for resolved paths.
 */
export function probeSpotAperture (cosOuter: number, radius: number, range: number): ProbeSpotAperture | undefined {
    if (!(radius > 0) || !Number.isFinite(radius)) return undefined;
    const gain = probeSpotFluxGain(cosOuter, radius, range);
    const fraction = Math.max(0.0001, (1 - clamp01(cosOuter)) * 0.5);
    const radiusSquared = radius * radius / fraction;
    const normalization = 1 / (fraction * gain);
    return gain > 0 && Number.isFinite(radiusSquared) && Number.isFinite(normalization) ? { radiusSquared, normalization } : undefined;
}

/** Returns the light tint in the exposure convention expected by the probe shader. */
export function getProbeLightTint (source: ProbeLight, indirectIntensity: number, matchSceneExposure = false): ProbePoint | null {
    if (!(indirectIntensity > 0) || !Number.isFinite(indirectIntensity)) return null;
    let gain = source instanceof DirectionalLight
        ? source.illuminance * 0.08 * indirectIntensity
        : source.luminousFlux * (0.08 / (4 * Math.PI)) * indirectIntensity;
    if (source instanceof SpotLight) {
        // The LDR luminousFlux getter returns luminance. Convert to the same units as HDR.
        if (!(source.size > 0) || !Number.isFinite(source.size)) return null;
        if (!getPipelineSceneData().isHDR) gain *= nt2lm(source.size);
        gain *= probeSpotFluxGain(Math.cos(toRadian(source.spotAngle * 0.5)), source.size, source.range);
    }
    if (!(gain > 0) || !Number.isFinite(gain)) return null;

    const { r, g, b } = source.color;
    if (source.useColorTemperature) ColorTemperatureToRGB(temperature, source.colorTemperature);
    else temperature.set(1, 1, 1);
    const tint: ProbePoint = [
        srgbToLinear(r / 255) * Math.max(0, temperature.x) * gain,
        srgbToLinear(g / 255) * Math.max(0, temperature.y) * gain,
        srgbToLinear(b / 255) * Math.max(0, temperature.z) * gain,
    ];
    if (!tint.every(Number.isFinite) || !tint.some((value) => value > 0)) return null;

    // HDR probe shaders decode standard-exposed coefficients into the active camera's exposure.
    if (matchSceneExposure && getPipelineSceneData().isHDR) {
        const exposure = Camera.standardExposureValue;
        tint[0] *= exposure;
        tint[1] *= exposure;
        tint[2] *= exposure;
    }
    return tint;
}

export function sampleLight (
    source: ProbeLight,
    bounds: ProbeBounds,
    indirectIntensity: number,
    geometryGuided = false,
    matchSceneExposure = false,
): ProbeLightSample | null {
    if (!source.enabledInHierarchy || source.baked || !(indirectIntensity > 0) || !Number.isFinite(indirectIntensity)) return null;

    let input: number[];
    let range: number | undefined;
    let outsideModel = false;
    if (source instanceof DirectionalLight) {
        const { x, y, z } = Vec3.transformQuat(direction, Vec3.FORWARD, source.node.worldRotation).normalize();
        input = [x, y, z];
    } else {
        const { x, y, z } = source.node.worldPosition;
        input = [x, y, z];
        range = source.range;
        outsideModel = !input.every((value, i) => value >= bounds.min[i] && value <= bounds.max[i]);
        // Geometry can evaluate lights outside the fitted domain without extrapolating the network.
        if (!(range > 0) || (outsideModel && !geometryGuided)) return null;
        if (source instanceof SpotLight) {
            const forward = Vec3.transformQuat(direction, Vec3.FORWARD, source.node.worldRotation).normalize();
            const cosine = clamp01(Math.cos(toRadian(source.spotAngle * 0.5)));
            input.push(forward.x, forward.y, forward.z, cosine, clamp01(source.angleAttenuationStrength));
        }
    }

    if (!input.every(Number.isFinite)) return null;
    const tint = getProbeLightTint(source, indirectIntensity, matchSceneExposure);
    if (!tint) return null;
    if (!geometryGuided || range === undefined) return { input, tint };
    const sampled: ProbeLightSample = { input, tint, range, outsideModel };
    if (source instanceof SpotLight) sampled.aperture = probeSpotAperture(input[6], source.size, range);
    return sampled;
}
