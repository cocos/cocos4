import type { Vec3 } from '../../../core';
import { createProbeDepthVisibility } from './probe-visibility';
import type { RuntimeProbeVisibility } from './probe-visibility';
import type { ProbePoint, ProbeSceneSnapshot } from './types';
import { neuralProbeWorkerSource } from './worker-source';

const format = 'cocos-neural-probe-visibility-v1';

export interface NeuralProbeVisibilityAssetData {
    format: typeof format;
    positions: ProbePoint[];
    resolution: number;
    maxDistance: number;
    depths: number[];
    sourceKeys: string[];
}

type WorkerVisibility = Omit<NeuralProbeVisibilityAssetData, 'depths' | 'sourceKeys'> & { depths: Uint16Array };

export function readProbeVisibility (
    value: unknown, positions: readonly Readonly<Vec3>[], sourceKeys: readonly string[], minDistance: number,
): RuntimeProbeVisibility | null {
    if (!value || typeof value !== 'object') return null;
    const data = value as Partial<NeuralProbeVisibilityAssetData>;
    const { resolution, maxDistance, depths } = data;
    if (data.format !== format || resolution === undefined || !Number.isInteger(resolution) || resolution < 4 || resolution > 64
        || maxDistance === undefined || !Number.isFinite(maxDistance) || maxDistance < minDistance || maxDistance <= 0
        || !Array.isArray(depths) || depths.length !== positions.length * resolution * resolution
        || !depths.every((depth) => Number.isInteger(depth) && depth >= 0 && depth <= 65535)
        || !Array.isArray(data.positions) || data.positions.length !== positions.length
        || !Array.isArray(data.sourceKeys) || !sourceKeys.length || !sourceKeys.every((key) => data.sourceKeys!.includes(key))) return null;
    if (!data.positions.every((point, i) => Array.isArray(point) && point.length === 3
        && point[0] === positions[i].x && point[1] === positions[i].y && point[2] === positions[i].z)) return null;
    return createProbeDepthVisibility(positions, { resolution, maxDistance, depths: Uint16Array.from(depths) },
        Math.max(0.002, maxDistance * 0.0002));
}

export async function bakeVisibilityInWorker (
    snapshot: ProbeSceneSnapshot, positions: ProbePoint[], maxDistance: number, sourceKeys: readonly string[],
): Promise<NeuralProbeVisibilityAssetData> {
    const url = URL.createObjectURL(new Blob([neuralProbeWorkerSource], { type: 'text/javascript' }));
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const instance = worker = new Worker(url);
        const baked = await new Promise<WorkerVisibility>((resolve, reject) => {
            instance.onmessage = ({ data }): void => {
                if (data?.type === 'visibility' && data.visibility?.depths instanceof Uint16Array) resolve(data.visibility);
                else reject(new Error(data?.message ?? 'Invalid neural probe visibility Worker reply.'));
            };
            instance.onerror = (error): void => reject(new Error(error.message || 'Neural probe visibility Worker failed.'));
            timer = setTimeout(() => reject(new Error('Neural probe visibility bake timed out.')), 120_000);
            instance.postMessage({ type: 'bake-probe-visibility', snapshot, positions, maxDistance },
                [snapshot.positions.buffer, snapshot.albedos.buffer, snapshot.twoSided.buffer]);
        });
        return { ...baked, depths: Array.from(baked.depths), sourceKeys: [...sourceKeys] };
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        worker?.terminate();
        URL.revokeObjectURL(url);
    }
}
