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

import type { ProbeModel, ProbePlacement, ProbeSceneSnapshot } from './types';
import { neuralProbeModelFormat, neuralProbeWorkerRevision } from './worker-source';

const cacheName = 'cocos-neural-light-scene';
const models = 'models';

export const trainingOptions = { trainingCount: 320, heldoutCount: 24, epochs: 320, seed: 4211 };

export async function sceneModelKey (scene: ProbeSceneSnapshot, placement: ProbePlacement): Promise<string> {
    const hashes = await Promise.all([scene.positions, scene.albedos, scene.twoSided].map(
        async (array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', array)))
            .map((x) => x.toString(16).padStart(2, '0')).join(''),
    ));
    const recipe = JSON.stringify([neuralProbeWorkerRevision, neuralProbeModelFormat, scene.lightDomain, placement, trainingOptions, hashes]);
    const address = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(recipe)));
    return Array.from(address).map((x) => x.toString(16).padStart(2, '0')).join('');
}

function isValid (artifact: ProbeModel | undefined, placement: ProbePlacement): artifact is ProbeModel {
    const { count, min, max } = placement;
    const { positions } = artifact?.placement ?? {};
    return artifact?.format === neuralProbeModelFormat
        && artifact.probeCount === count
        && artifact.layers?.join(',') === `3,18,18,${count * 27}`
        && Array.isArray(positions) && positions.length === count
        && positions.every((point) => point.length === 3 && point.every((x, i) => Number.isFinite(x) && x >= min[i] && x <= max[i]))
        && artifact.weights instanceof Float32Array
        && artifact.weights.length === 18 * 4 + 18 * 19 + count * 27 * 19
        && artifact.weights.every(Number.isFinite);
}

async function access<T> (mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(cacheName, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(models);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('Neural light probe cache is blocked.'));
    });
    try {
        return await new Promise<T>((resolve, reject) => {
            const transaction = db.transaction(models, mode);
            const request = operation(transaction.objectStore(models));
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = transaction.onerror = () => reject(transaction.error ?? request.error);
        });
    } finally {
        db.close();
    }
}

export async function readModel (key: string, placement: ProbePlacement): Promise<ProbeModel | null> {
    const artifact = await access<ProbeModel | undefined>('readonly', (store) => store.get(key));
    return isValid(artifact, placement) ? artifact : null;
}

export async function writeModel (key: string, artifact: ProbeModel, placement: ProbePlacement): Promise<void> {
    if (!isValid(artifact, placement)) throw new Error('Neural probe model has invalid dimensions or data.');
    await access('readwrite', (store) => store.put(artifact, key));
}
