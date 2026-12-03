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

import type { ProbeLightKind, ProbeModel, ProbePlacement, ProbeSceneSnapshot } from './types';
import {
    neuralProbeDirectionalModelFormat, neuralProbeModelFormat, neuralProbeSpotModelFormat, neuralProbeWorkerRevision,
} from './worker-source';

const cacheName = 'cocos-neural-light-scene';
const models = 'models';

export const trainingOptions = {
    omni: { trainingCount: 320, heldoutCount: 24, epochs: 320, seed: 4211 },
    spot: { trainingCount: 512, heldoutCount: 24, epochs: 280, seed: 4211 },
    directional: { trainingCount: 192, heldoutCount: 24, epochs: 220, seed: 4211 },
};

const layouts: Record<ProbeLightKind, { format: string; input: number; hidden: number }> = {
    omni: { format: neuralProbeModelFormat, input: 3, hidden: 18 },
    spot: { format: neuralProbeSpotModelFormat, input: 8, hidden: 48 },
    directional: { format: neuralProbeDirectionalModelFormat, input: 3, hidden: 32 },
};

export async function sceneModelKeys (
    scene: ProbeSceneSnapshot,
    placement: ProbePlacement,
    kinds: ProbeLightKind[],
): Promise<Map<ProbeLightKind, string>> {
    const hashes = await Promise.all([scene.positions, scene.albedos, scene.twoSided].map(
        async (array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', array)))
            .map((x) => x.toString(16).padStart(2, '0')).join(''),
    ));
    const keys = await Promise.all(kinds.map(async (kind): Promise<[ProbeLightKind, string]> => {
        const recipe = JSON.stringify([neuralProbeWorkerRevision, layouts[kind].format, scene.lightDomain,
            placement, trainingOptions[kind], hashes]);
        const address = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(recipe)));
        return [kind, Array.from(address).map((x) => x.toString(16).padStart(2, '0')).join('')];
    }));
    return new Map(keys);
}

export function isProbeModel (artifact: ProbeModel | undefined, placement: ProbePlacement, kind: ProbeLightKind): artifact is ProbeModel {
    const { count, min, max } = placement;
    const { format, input, hidden } = layouts[kind];
    const { positions } = artifact?.placement ?? {};
    return artifact?.format === format
        && (artifact.lightKind ?? 'omni') === kind
        && artifact.probeCount === count
        && artifact.layers?.join(',') === `${input},${hidden},${hidden},${count * 27}`
        && artifact.inputCenter?.length === input && artifact.inputCenter.every(Number.isFinite)
        && artifact.inputScale?.length === input && artifact.inputScale.every((value) => Number.isFinite(value) && value > 0)
        && Array.isArray(positions) && positions.length === count
        && positions.every((point) => point.length === 3 && point.every((x, i) => Number.isFinite(x) && x >= min[i] && x <= max[i]))
        && artifact.weights instanceof Float32Array
        && artifact.weights.length === hidden * (input + 1) + (hidden + count * 27) * (hidden + 1)
        && artifact.weights.every(Number.isFinite);
}

async function access<T> (mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(cacheName, 1);
        request.onupgradeneeded = (): void => { request.result.createObjectStore(models); };
        request.onsuccess = (): void => resolve(request.result);
        request.onerror = (): void => reject(request.error);
        request.onblocked = (): void => reject(new Error('Neural light probe cache is blocked.'));
    });
    try {
        return await new Promise<T>((resolve, reject) => {
            const transaction = db.transaction(models, mode);
            const request = operation(transaction.objectStore(models));
            transaction.oncomplete = (): void => resolve(request.result);
            transaction.onabort = transaction.onerror = (): void => reject(transaction.error ?? request.error);
        });
    } finally {
        db.close();
    }
}

export async function readModel (key: string, placement: ProbePlacement, kind: ProbeLightKind): Promise<ProbeModel | null> {
    const artifact = await access('readonly', (store) => store.get(key) as IDBRequest<ProbeModel | undefined>);
    return isProbeModel(artifact, placement, kind) ? artifact : null;
}

export async function writeModel (key: string, artifact: ProbeModel): Promise<void> {
    await access('readwrite', (store) => store.put(artifact, key));
}
