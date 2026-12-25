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

import { localTransportFormat } from './local-transport';
import { isProbeModel } from './model-validation';
import type { ProbeLightKind, ProbeModel, ProbePlacement, ProbeTrainingSampleCache } from './types';

// Preserve existing imports without making model or recipe readers depend on IndexedDB.
export { isProbeModel };
export { probeModelWeightCount } from './model-layout';
export { sceneModelKeys } from './scene-model-keys';
export { getProbeTrainingRecipes, maxNeuralProbeTrainingPoses, NeuralProbeTrainingQuality, trainingOptions } from './training-recipes';
export type { ProbeTrainingOptions, ProbeTrainingRecipes } from './training-recipes';

const cacheName = 'cocos-neural-light-scene';
const models = 'models';
const trainingSamples = 'training-samples';
const trainingSampleAge = 'by-age-and-size';
const trainingCacheBytes = 48 * 1024 * 1024;
const trainingCacheRevision = 'probe-placement-triangle-irradiance-v7';
// Preserve dense and explicitly bound assets. The Worker checks its sampling
// recipe separately so an old uniform corpus cannot silently skip refinement.
const localFitRevision = 'residual-sampling-v2';

// Old MLP assets can still be refined. Their labels and trained models must
// never replace local transport data for the same authored scene.
export function trainingCacheKey (key: string, localTransport: boolean): string {
    return localTransport ? `${localTransportFormat}:${key}` : key;
}

function openCache (): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(cacheName, 3);
        request.onupgradeneeded = (): void => {
            const db = request.result;
            if (!db.objectStoreNames.contains(models)) db.createObjectStore(models);
            const samples = db.objectStoreNames.contains(trainingSamples)
                ? request.transaction!.objectStore(trainingSamples) : db.createObjectStore(trainingSamples);
            if (!samples.indexNames.contains(trainingSampleAge)) samples.createIndex(trainingSampleAge, ['writtenAt', 'bytes']);
        };
        request.onsuccess = (): void => resolve(request.result);
        request.onerror = (): void => reject(request.error);
        request.onblocked = (): void => reject(new Error('Neural light probe cache is blocked.'));
    });
}

async function access<T> (name: string, mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await openCache();
    try {
        return await new Promise<T>((resolve, reject) => {
            const transaction = db.transaction(name, mode);
            const request = operation(transaction.objectStore(name));
            transaction.oncomplete = (): void => resolve(request.result);
            transaction.onabort = transaction.onerror = (): void => reject(transaction.error ?? request.error);
        });
    } finally {
        db.close();
    }
}

export async function readModel (key: string, placement: ProbePlacement, kind: ProbeLightKind): Promise<ProbeModel | null> {
    const address = fittedModelKey(key, kind !== 'directional');
    const artifact = await access(
        models,
        'readonly',
        (store) => store.get(`${trainingCacheRevision}:${address}`) as IDBRequest<ProbeModel | undefined>,
    );
    return isProbeModel(artifact, placement, kind) ? artifact : null;
}

export async function writeModel (key: string, artifact: ProbeModel): Promise<void> {
    const address = fittedModelKey(key, artifact.format === localTransportFormat);
    await access(models, 'readwrite', (store) => store.put(artifact, `${trainingCacheRevision}:${address}`));
}

function fittedModelKey (key: string, localTransport: boolean): string {
    return localTransport ? `${localFitRevision}:${trainingCacheKey(key, true)}` : key;
}

interface TrainingSampleRecord {
    cache: ProbeTrainingSampleCache;
    bytes: number;
    writtenAt: number;
}

export async function readTrainingSamples (key: string): Promise<ProbeTrainingSampleCache | undefined> {
    const record = await access(
        trainingSamples,
        'readonly',
        (store) => store.get(`${trainingCacheRevision}:${key}`) as IDBRequest<TrainingSampleRecord | undefined>,
    );
    return record?.cache;
}

export async function writeTrainingSamples (key: string, cache: ProbeTrainingSampleCache): Promise<void> {
    // Include an estimate for the structured-cloned pose arrays and metadata.
    const bytes = cache.targets.byteLength + cache.heldoutTargets.byteLength
        + 128 * (cache.poses.length + cache.heldoutPoses.length + cache.positions.length);
    if (bytes > trainingCacheBytes) return;
    const db = await openCache();
    try {
        await new Promise<void>((resolve, reject) => {
            const transaction = db.transaction(trainingSamples, 'readwrite');
            const store = transaction.objectStore(trainingSamples);
            const address = `${trainingCacheRevision}:${key}`;
            const records: { key: IDBValidKey; bytes: number }[] = [];
            // Read index keys rather than cloning every cached coefficient buffer.
            const scan = store.index(trainingSampleAge).openKeyCursor();
            scan.onsuccess = (): void => {
                const cursor = scan.result;
                if (cursor) {
                    if (cursor.primaryKey !== address) {
                        const [, size] = cursor.key as [number, number];
                        records.push({ key: cursor.primaryKey, bytes: size });
                    }
                    cursor.continue();
                    return;
                }
                let used = bytes + records.reduce((sum, record) => sum + record.bytes, 0);
                for (const record of records) {
                    if (used <= trainingCacheBytes) break;
                    store.delete(record.key);
                    used -= record.bytes;
                }
                store.put({ cache, bytes, writtenAt: Date.now() }, address);
            };
            transaction.oncomplete = (): void => resolve();
            transaction.onabort = transaction.onerror = (): void => reject(transaction.error ?? scan.error);
        });
    } finally {
        db.close();
    }
}
