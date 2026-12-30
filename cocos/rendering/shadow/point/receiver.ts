import type { Buffer, Device } from '../../../gfx';
import type { Model } from '../../../render-scene/scene/model';
import type { Scene } from '../../../scene-graph/scene';
import { UBONeuralPointShadow } from '../../define';
import type { PointShadowBounds } from './field-types';

export type { PointShadowBounds } from './field-types';

// Keep the model-facing contract independent of the optional Web solver and its Worker.
interface PointShadowMap {
    readonly receiverPose: { readonly position: readonly number[]; readonly range: number } | null;
    readonly beforeRelease: Set<() => void>;
    getBuffer(device: Device): Buffer;
}

interface ShadowEntry {
    readonly solver: PointShadowMap;
    readonly visibility: number;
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

/** Among lights reaching this model, prefer the smallest explicit region, then the closest light. */
export function findPointShadow (scene: Scene, model: Model): PointShadowMap | undefined {
    const fields = scenes.get(scene);
    if (!fields || !model.worldBounds) return undefined;
    const { center, halfExtents } = model.worldBounds;
    const { x, y, z } = center;
    const { layer } = model.node;
    const { visFlags } = model;
    let best: PointShadowMap | undefined;
    let size = Infinity;
    let distance = Infinity;
    for (const { bounds, solver, visibility } of fields) {
        // Match the forward and additive queues, including custom model visibility flags.
        if (!visibility || ((visibility & layer) !== layer && !(visibility & visFlags))) continue;
        const pose = solver.receiverPose;
        if (!pose) continue;
        let volume = Infinity;
        if (bounds) {
            const { min, max } = bounds;
            if (x < min.x || y < min.y || z < min.z || x > max.x || y > max.y || z > max.z) continue;
            volume = (max.x - min.x) * (max.y - min.y) * (max.z - min.z);
        }
        const { position, range } = pose;
        const dx = position[0] - x;
        const dy = position[1] - y;
        const dz = position[2] - z;
        const d = dx * dx + dy * dy + dz * dz;
        if (volume > size || (volume === size && d >= distance)) continue;
        // A large receiver can be partly lit even when its center is outside the light sphere.
        if (d >= range * range) {
            const gapX = Math.max(0, Math.abs(dx) - halfExtents.x);
            const gapY = Math.max(0, Math.abs(dy) - halfExtents.y);
            const gapZ = Math.max(0, Math.abs(dz) - halfExtents.z);
            if (gapX * gapX + gapY * gapY + gapZ * gapZ >= range * range) continue;
        }
        best = solver;
        size = volume;
        distance = d;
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
