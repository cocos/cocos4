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
import type { Light } from '../../../3d/lights/light-component';
import { PointLight } from '../../../3d/lights/point-light-component';
import { SphereLight } from '../../../3d/lights/sphere-light-component';
import { SpotLight } from '../../../3d/lights/spot-light-component';
import { clamp01, Quat, toRadian, Vec3 } from '../../../core';
import { srgbToLinear } from '../../../core/math/color';
import { Camera } from '../../../render-scene/scene/camera';
import { ColorTemperatureToRGB } from '../../../render-scene/scene/light';
import { getPipelineSceneData } from '../../../rendering/pipeline-scene-data-utils';
import type { ProbeBounds, ProbeLightKind, ProbeLightTrainingPath, ProbePoint } from './types';

export type ProbeLight = DirectionalLight | PointLight | SphereLight | SpotLight;

export function isProbeLight (light: Light | null): light is ProbeLight {
    return light instanceof SphereLight || light instanceof PointLight || light instanceof SpotLight || light instanceof DirectionalLight;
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
}

/** Returns the light tint in the exposure convention expected by the probe shader. */
export function getProbeLightTint (source: ProbeLight, indirectIntensity: number, matchSceneExposure = false): ProbePoint | null {
    if (!(indirectIntensity > 0) || !Number.isFinite(indirectIntensity)) return null;
    const gain = source instanceof DirectionalLight
        ? source.illuminance * 0.08 * indirectIntensity
        : source.luminousFlux * (0.08 / (4 * Math.PI)) * indirectIntensity;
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
    source: ProbeLight, bounds: ProbeBounds, indirectIntensity: number, geometryGuided = false, matchSceneExposure = false,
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
    return geometryGuided && range !== undefined ? { input, tint, range, outsideModel } : { input, tint };
}
