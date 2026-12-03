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
import { clamp01, toRadian, Vec3 } from '../../../core';
import { srgbToLinear } from '../../../core/math/color';
import { ColorTemperatureToRGB } from '../../../render-scene/scene/light';
import type { ProbeBounds, ProbeLightKind, ProbePoint } from './types';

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

export function sampleLight (source: ProbeLight, bounds: ProbeBounds, indirectIntensity: number)
    : { input: number[]; tint: ProbePoint } | null {
    if (!source.enabledInHierarchy || source.baked || !(indirectIntensity > 0) || !Number.isFinite(indirectIntensity)) return null;

    let input: number[];
    let gain: number;
    if (source instanceof DirectionalLight) {
        const { x, y, z } = Vec3.transformQuat(direction, Vec3.FORWARD, source.node.worldRotation).normalize();
        input = [x, y, z];
        gain = source.illuminance * 0.08 * indirectIntensity;
    } else {
        const { x, y, z } = source.node.worldPosition;
        input = [x, y, z];
        // A local source outside the fitted domain cannot use an interior prediction.
        if (!(source.range > 0) || !input.every((value, i) => value >= bounds.min[i] && value <= bounds.max[i])) return null;
        gain = source.luminousFlux * (0.08 / (4 * Math.PI)) * indirectIntensity;
        if (source instanceof SpotLight) {
            const forward = Vec3.transformQuat(direction, Vec3.FORWARD, source.node.worldRotation).normalize();
            const cosine = clamp01(Math.cos(toRadian(source.spotAngle * 0.5)));
            input.push(forward.x, forward.y, forward.z, cosine, clamp01(source.angleAttenuationStrength));
        }
    }

    if (!(gain > 0) || !Number.isFinite(gain) || !input.every(Number.isFinite)) return null;
    const { r, g, b } = source.color;
    if (source.useColorTemperature) ColorTemperatureToRGB(temperature, source.colorTemperature);
    else temperature.set(1, 1, 1);
    const tint: ProbePoint = [
        srgbToLinear(r / 255) * Math.max(0, temperature.x) * gain,
        srgbToLinear(g / 255) * Math.max(0, temperature.y) * gain,
        srgbToLinear(b / 255) * Math.max(0, temperature.z) * gain,
    ];
    return tint.every(Number.isFinite) && tint.some((value) => value > 0) ? { input, tint } : null;
}
