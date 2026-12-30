import type { Vec3 } from '../../../core';
import type { Buffer, Device } from '../../../gfx';
import type { Model } from '../../../render-scene/scene/model';
import type { Scene } from '../../../scene-graph/scene';
import { UBONeuralPointShadow } from '../../define';
import type { PointShadowBounds } from './field-types';

export type { PointShadowBounds } from './field-types';

// Keep the model-facing contract independent of the optional Web solver and its Worker.
interface PointShadowMap {
    readonly pose: { readonly position: readonly number[] } | null;
    readonly beforeRelease: Set<() => void>;
    getBuffer(device: Device): Buffer;
}

interface ShadowEntry {
    readonly solver: PointShadowMap;
    readonly bounds?: PointShadowBounds;
}

const scenes = new WeakMap<Scene, Set<ShadowEntry>>();

/** Publish only completed maps. No probe volume or SH coefficients are required. */
export function publishPointShadow (scene: Scene, entry: ShadowEntry, visible: boolean): void {
    let fields = scenes.get(scene);
    if (!visible) {
        fields?.delete(entry);
        if (!fields?.size) scenes.delete(scene);
        return;
    }
    if (!fields) scenes.set(scene, fields = new Set());
    fields.add(entry);
}

/** One depth map per draw. Prefer the smallest explicit region, then the closest enabled light. */
export function findPointShadow (scene: Scene, center: Readonly<Vec3>): PointShadowMap | undefined {
    const fields = scenes.get(scene);
    if (!fields) return undefined;
    let best: PointShadowMap | undefined;
    let size = Infinity;
    let distance = Infinity;
    for (const { bounds, solver } of fields) {
        const pose = solver.pose;
        if (!pose) continue;
        let volume = Infinity;
        const { x, y, z } = center;
        if (bounds) {
            const { min, max } = bounds;
            if (x < min.x || y < min.y || z < min.z || x > max.x || y > max.y || z > max.z) continue;
            volume = (max.x - min.x) * (max.y - min.y) * (max.z - min.z);
        }
        const p = pose.position;
        const d = (p[0] - x) ** 2 + (p[1] - y) ** 2 + (p[2] - z) ** 2;
        if (volume < size || (volume === size && d < distance)) {
            best = solver;
            size = volume;
            distance = d;
        }
    }
    return best;
}

/** A draw or SubModel.update can run before the next SH update, even after the light was disabled. */
export function watchPointShadow (
    model: Model,
    solver: PointShadowMap,
    depth: Buffer,
    reset: () => void,
): (skipRefresh?: boolean) => void {
    const detach = (skipRefresh = false): void => {
        solver.beforeRelease.delete(detach);
        reset();
        // Destroying the receiver or immediately replacing the depth map needs no intermediate variant.
        if (skipRefresh) return;
        model.onMacroPatchesStateChanged();
        const binding = UBONeuralPointShadow.BINDING;
        for (const { descriptorSet } of model.subModels) {
            if (descriptorSet.getBuffer(binding) === depth && model.localBuffer) {
                // The inactive shader no longer reads this slot. Drop the shared buffer before destroying it.
                descriptorSet.bindBuffer(binding, model.localBuffer);
                descriptorSet.update();
            }
        }
    };
    solver.beforeRelease.add(detach);
    return detach;
}
