import { EDITOR_NOT_IN_PREVIEW, MINIGAME, NODEJS, WECHAT } from 'internal:constants';
import { Vec3, cclegacy } from '../../core';
import type { Light } from '../../3d/lights/light-component';
import type { ProbePoint } from './runtime/types';

// Prefer progressive updates and shared SH on WeChat. Receivers still check shader and buffer compatibility.
export const useMobileProbeDefaults = MINIGAME && WECHAT;

export function isProbeSceneView (): boolean {
    return EDITOR_NOT_IN_PREVIEW && !NODEJS && !cclegacy.GAME_VIEW;
}

export function finiteVolume (min: ProbePoint, max: ProbePoint): boolean {
    return min.every((value, i) => Number.isFinite(value) && Number.isFinite(max[i]) && value < max[i]);
}

/** Keep the original serialized endpoints and their object identities for existing scenes and scripts. */
export function setProbeVolumeBounds (
    volume: { minPosition: Vec3; maxPosition: Vec3 },
    center: Readonly<Vec3>,
    size: Readonly<Vec3>,
): void {
    const halfSize = Vec3.multiplyScalar(new Vec3(), size, 0.5);
    const min = Vec3.subtract(new Vec3(), center, halfSize);
    const max = Vec3.add(new Vec3(), center, halfSize);
    if (!finiteVolume([min.x, min.y, min.z], [max.x, max.y, max.z])) return;
    volume.minPosition.set(min);
    volume.maxPosition.set(max);
}

/** Follow the same explicit list, legacy single light and automatic discovery order as ProbeLightSources. */
export function includesProbeLight (lights: readonly (Light | null)[], light: object, legacy?: Light | null): boolean {
    if (!lights.length) return !legacy || legacy.ownsRenderLight(light);
    for (const source of lights) {
        if (source?.ownsRenderLight(light)) return true;
    }
    return false;
}

export function probeLightScale (lights: readonly (Light | null)[], scales: readonly number[], light: Light): number {
    const scale = scales[lights.indexOf(light)];
    return Number.isFinite(scale) ? Math.max(0, scale) : 1;
}
