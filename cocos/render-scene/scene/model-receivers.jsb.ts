import type { Vec3 } from '../../core';
import type { Buffer, DescriptorSet, Device } from '../../gfx';
import type { Scene } from '../../scene-graph/scene';
import type { IMacroPatch } from '../core/pass';
import type { Model } from './model';

// OpenHarmony preserves the Web Model class for JSB type information. Native
// Model updates SH in C++ and never instantiates its Web surface receivers.
export class RuntimeProbeReceiver {
    public readonly owner = '';
    public readonly active = false;
    constructor (model: Model, device: Device, isDefaultModel: boolean, rebind: () => Float32Array | null, upload: () => void) {}
    public suspend (): void {}
    public clear (): void {}
    public detach (): void {}
    public destroy (): void {}
    public upload (target: Buffer, values: Float32Array): void {}
    public getPatches (patches: IMacroPatch[] | null): IMacroPatch[] | null { return patches; }
    public bind (descriptorSet: DescriptorSet): void {}
    public invalidateNeuralSurface (): void {}
    public update (localSHData: Float32Array | null, hasLightmap: boolean): void {}
}

interface PointShadowMap {
    getBuffer(device: Device): Buffer;
}

// Native has no Web point-shadow map or per-model Web buffer bindings.
export function findPointShadow (scene: Scene, center: Readonly<Vec3>): PointShadowMap | undefined { return undefined; }
export function watchPointShadow (model: Model, solver: PointShadowMap, depth: Buffer, reset: () => void): (skipRefresh?: boolean) => void {
    return reset;
}
