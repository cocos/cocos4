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
import { Camera, CameraUsage } from '../../../render-scene/scene/camera';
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

type LightPose = Pick<ProbeLightSample, 'range' | 'aperture'> & { input: readonly number[] };

export function equalValues (a: ArrayLike<number>, b: ArrayLike<number>): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; ++i) if (a[i] !== b[i]) return false;
    return true;
}

export function equalPoses (a: LightPose, b: LightPose): boolean {
    return a.range === b.range && a.aperture?.radiusSquared === b.aperture?.radiusSquared && equalValues(a.input, b.input);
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

const legacyIndirectScale = 0.08;
const legacyIntensityLimit = 100;

function emission (light: ProbeLight): number {
    if (!light.enabledInHierarchy || light.baked) return 0;
    if (!(light instanceof DirectionalLight) && (!(light.range > 0) || !Number.isFinite(light.range))) return 0;
    if (light instanceof SpotLight && (!(light.size > 0) || !Number.isFinite(light.size))) return 0;
    const { r, g, b } = light.color;
    if (!(r || g || b)) return 0;
    const power = light instanceof DirectionalLight ? light.illuminance : light.luminousFlux;
    return Number.isFinite(power) && power > 0 ? power : 0;
}

export function isEmittingProbeLight (light: ProbeLight): boolean {
    return emission(light) > 0;
}

function cameraExposure (scene: Scene | null): number {
    // One SH field is shared by all cameras. Protect the brightest game view;
    // the shader still applies each camera's own exposure exactly once.
    let exposure = Camera.standardExposureValue;
    const cameras = scene?.renderScene?.cameras;
    if (cameras) {
        for (const camera of cameras) {
            const game = camera.cameraUsage === CameraUsage.GAME || camera.cameraUsage === CameraUsage.GAME_VIEW;
            if (camera.enabled && game && Number.isFinite(camera.exposure)) {
                exposure = Math.max(exposure, camera.exposure);
            }
        }
    }
    return exposure;
}

type ReadLight = (light: ProbeLight, scale: number) => ProbeLightSample | null;

interface LightVolume {
    readonly node: { readonly scene: Scene | null };
    readonly automaticProbeExposure: boolean;
    readonly matchSceneExposure?: boolean;
    readonly indirectIntensity?: number;
    readonly lights?: readonly (Light | null)[];
    readonly light?: Light | null;
    getLightIndirectScale(light: ProbeLight): number;
}

interface ProbeCalibration {
    intensity: number;
    legacyPower?: WeakMap<ProbeLight, number>;
}

// A field can be rebuilt after a fade, retrain or solver change. Meter the
// authored units once per component, not the first non-black sample of a lamp.
const calibrations = new WeakMap<LightVolume, ProbeCalibration>();

export function captureProbeCalibration (volume: LightVolume): ProbeCalibration {
    const intensity = Math.max(1, volume.indirectIntensity ?? 1);
    const calibration: ProbeCalibration = { intensity };
    // Old scenes at or above the former slider maximum already supply
    // their own unit conversion. Leave those, and non-HDR assets, alone.
    if (!volume.automaticProbeExposure && volume.matchSceneExposure !== false && intensity < legacyIntensityLimit && getPipelineSceneData().isHDR) {
        const lamps = volume.lights?.length ? volume.lights : volume.light ? [volume.light]
            : volume.node.scene?.getComponentsInChildren(Light) ?? [];
        const powers = new WeakMap<ProbeLight, number>();
        for (const light of lamps) {
            if (isProbeLight(light)) {
                // Capture each lamp separately, including switched-off ones.
                // Only emitting samples contribute to the live sum below.
                powers.set(light, light instanceof DirectionalLight ? light.illuminance : light.luminousFlux);
            }
        }
        calibration.legacyPower = powers;
    }
    calibrations.set(volume, calibration);
    return calibration;
}

/** One batch per field so a replacement can warm up while the old field is still visible. */
export class ProbeLightBatch {
    // A null meter remembers an unavailable domain until metering is reset.
    public exposure?: ProbeExposure | null;
    private samples?: readonly (ProbeLightSample | null)[];

    constructor (
        private readonly volume: LightVolume,
        private readonly bounds: () => ProbeBounds | null,
        private readonly read: ReadLight,
        private readonly diffuseReflectance?: number,
        private readonly owner: LightVolume = volume,
    ) {}

    public sync (lights: readonly ProbeLight[]): void {
        const { volume } = this;
        if (this.owner.matchSceneExposure === false || !getPipelineSceneData().isHDR) {
            this.exposure = undefined;
        } else if (this.exposure === undefined && lights.length) {
            const calibration = calibrations.get(this.owner) ?? captureProbeCalibration(this.owner);
            const bounds = this.owner.automaticProbeExposure || calibration.legacyPower ? this.bounds() : null;
            this.exposure = bounds && new ProbeExposure(volume.node.scene, bounds, this.diffuseReflectance, calibration);
        }
        // Even an empty list must invalidate the previous metering revision.
        this.samples = this.exposure?.sync(lights, this.read, volume);
    }

    public sample (light: ProbeLight, index: number): ProbeLightSample | null {
        // A rejected metered sample is final. Only unmetered fields read lazily.
        return this.samples ? this.samples[index] : this.read(light, this.volume.getLightIndirectScale(light));
    }
}

/** Meter only samples which can contribute to this field, before publishing any tint. */
export class ProbeExposure {
    private readonly references: number[] = [];
    private readonly weights: number[] = [];
    private readonly samples: (ProbeLightSample | null)[] = [];
    private revision = 0;
    private readonly lamps = new WeakMap<ProbeLight, {
        revision: number;
        reference: number; exposure: number; range: number; angle: number; size: number; scale: number;
    }>();

    constructor (
        private readonly scene: Scene | null,
        private readonly bounds: ProbeBounds,
        private readonly diffuseReflectance?: number,
        private readonly calibration: ProbeCalibration = { intensity: 1 },
    ) {}

    /** The returned array is scratch storage, valid only until the next sync. */
    public sync (
        lights: readonly ProbeLight[],
        read: ReadLight,
        volume: Pick<LightVolume, 'getLightIndirectScale'>,
    ): readonly (ProbeLightSample | null)[] {
        const { references, weights, samples } = this;
        ++this.revision;
        references.fill(0);
        weights.fill(0);
        samples.length = lights.length;
        for (let i = 0; i < lights.length; ++i) {
            const light = lights[i];
            const scale = volume.getLightIndirectScale(light);
            const sample = read(light, scale);
            samples[i] = sample;
            if (!sample) continue;
            // Sum instead of taking the maximum: a second lamp fading through
            // the first one's power must not produce a peak at the crossover.
            // Normalize attenuation so a common dimmer remains a linear control.
            const { type, color } = light;
            const weight = Math.min(1, scale) * srgbToLinear(Math.max(color.r, color.g, color.b) / 255);
            references[type] = (references[type] || 0) + emission(light) * weight;
            weights[type] = Math.max(weights[type] || 0, weight);
        }
        const exposure = cameraExposure(this.scene);
        const { intensity, legacyPower } = this.calibration;
        for (let i = 0; i < lights.length; ++i) {
            const sample = samples[i];
            if (!sample) continue;
            const light = lights[i];
            const reference = references[light.type] / weights[light.type];
            const range = light instanceof DirectionalLight ? 0 : light.range;
            const angle = light instanceof SpotLight ? light.spotAngle : 0;
            const size = light instanceof SpotLight ? light.size : 0;
            let lamp = this.lamps.get(light);
            if (!lamp) {
                lamp = { reference: 0, exposure: 0, range: 0, angle: 0, size: 0, scale: 1, revision: 0 };
                this.lamps.set(light, lamp);
            }
            if (lamp.reference !== reference || lamp.exposure !== exposure
                || lamp.range !== range || lamp.angle !== angle || lamp.size !== size) {
                lamp.reference = reference;
                lamp.exposure = exposure;
                lamp.range = range;
                lamp.angle = angle;
                lamp.size = size;
                // Re-evaluate the protection when the camera or cone changes.
                // A dimmer changes the live sum, never the authored calibration.
                const recovery = legacyPower ? this.legacyRecovery(light, legacyPower.get(light) ?? 0, exposure) : 1;
                lamp.scale = 1;
                if (recovery > 0) {
                    const strength = legacyPower ? 1 : intensity;
                    const gain = meterProbeExposure(this.scene, light, this.bounds, this.diffuseReflectance, reference, exposure, strength) ?? 1;
                    lamp.scale = legacyPower ? 1 + Math.max(0, gain / intensity - 1) * recovery : gain;
                }
            }
            lamp.revision = this.revision;
            const { tint } = sample;
            tint[0] *= lamp.scale;
            tint[1] *= lamp.scale;
            tint[2] *= lamp.scale;
        }
        return samples;
    }

    private legacyRecovery (light: ProbeLight, power: number, exposure: number): number {
        // Only bridge a severe deficit relative to the authored units.
        // Blend over 8–10 stops and taper to zero over the last stop of
        // the old intensity slider. Unknown lamp units stay untouched.
        const { intensity } = this.calibration;
        const gain = meterProbeExposure(this.scene, light, this.bounds, this.diffuseReflectance, power, exposure, intensity) ?? 1;
        const deficit = clamp01((Math.log2(gain / intensity) - 8) / 2);
        const t = Math.min(deficit, clamp01(Math.log2(legacyIntensityLimit / intensity)));
        return t * t * (3 - 2 * t);
    }

    /** Dynamic and custom receivers must not resurrect a rejected sample at unit gain. */
    public scale (light: ProbeLight): number {
        const lamp = this.lamps.get(light);
        return lamp?.revision === this.revision ? lamp.scale : 0;
    }
}

/** Estimate a single lamp's reference illuminance without using the current light pose. */
export function meterProbeExposure (
    scene: Scene | null,
    light: ProbeLight,
    bounds: ProbeBounds,
    diffuseReflectance?: number,
    reference = emission(light),
    exposure = cameraExposure(scene),
    intensity = 1,
): number | undefined {
    if (!scene || !getPipelineSceneData().isHDR) return 1;
    if (!(reference > 0)) return undefined;
    const { min, max } = bounds;
    const x = max[0] - min[0];
    const y = max[1] - min[1];
    const z = max[2] - min[2];
    const area = 2 * (x * y + x * z + y * z);
    if (!(area > 0) || !Number.isFinite(area)) return 1;
    // Local flux is spread over the enclosure, limited to a sphere of half
    // the light range. Directional lights already specify illuminance.
    const lux = light instanceof DirectionalLight ? reference
        : reference / Math.min(area, Math.PI * light.range * light.range);
    if (!(lux > 0) || !Number.isFinite(lux)) return undefined;
    let concentration = 1;
    if (light instanceof SpotLight) {
        if (!(light.size > 0)) return undefined;
        const gain = probeSpotFluxGain(Math.cos(toRadian(light.spotAngle * 0.5)), light.size, light.range);
        if (!(gain > 0)) return undefined;
        // A dark enclosure can still have a bright patch inside the cone.
        // Meter a gray patch with the same finite-aperture gain as its tint.
        // Only the reference floor uses it, not the whole enclosure.
        concentration = Math.max(1, gain);
    }
    const gray = 0.18;
    // Reserve highlight headroom on reflective surfaces. In a diffuse enclosure
    // the default three bounces and the receiver give rho² * (1 + rho + rho²).
    // Keep this metering reference fixed when the bounce budget changes, so
    // extra transport still adds light. Dark and unmeasured scenes use gray.
    const rho = typeof diffuseReflectance === 'number' && Number.isFinite(diffuseReflectance)
        ? clamp01(diffuseReflectance) : 0;
    const diffuse = Math.max(gray * gray, rho * rho * (1 + rho + rho * rho));
    const response = Math.max(gray * gray * concentration, diffuse);
    const reflected = lux * exposure * response / Math.PI;
    const floor = diffuse / (gray * 2 ** 14);
    const base = gray / Math.hypot(reflected, floor);
    // Reserve at most two extra stops for dark diffuse surfaces below
    // the metering knee. Fade out at twice the knee and at middle gray
    // reflectance. No dependence on pose, visibility or previous frames.
    const dark = rho > 0 ? clamp01(1 - reflected / (2 * floor)) ** 2 * (1 - clamp01(rho / gray)) : 0;
    if (!dark || intensity >= 4) return Math.max(1, base / legacyIndirectScale);
    const shadow = gray / Math.hypot(reflected, floor * (1 - 0.75 * dark));
    // Fade the *additional* lift out over the same two authored stops.
    // intensity * lift interpolates from shadow to 4 * base, never decreasing.
    const lift = base + (shadow - base) * ((4 / Math.max(1, intensity) - 1) / 3);
    return Math.max(1, lift / legacyIndirectScale);
}

/** Returns the light tint in the exposure convention expected by the probe shader. */
export function getProbeLightTint (source: ProbeLight, indirectIntensity: number, matchSceneExposure = false): ProbePoint | null {
    if (!(indirectIntensity > 0) || !Number.isFinite(indirectIntensity)) return null;
    let gain = source instanceof DirectionalLight
        ? source.illuminance * legacyIndirectScale * indirectIntensity
        : source.luminousFlux * (legacyIndirectScale / (4 * Math.PI)) * indirectIntensity;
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
        if (!(range > 0) || !Number.isFinite(range) || (outsideModel && !geometryGuided)) return null;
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
