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

import { localStride, localTransportFormat, validateLocalTransport } from './local-transport';
import type { ProbeLightKind, ProbeModel, ProbePlacement, ProbeSceneSnapshot, ProbeTrainingSampleCache } from './types';
import {
    neuralProbeDirectionalModelFormat, neuralProbeModelFormat, neuralProbeSpotModelFormat,
} from './worker-source';

const cacheName = 'cocos-neural-light-scene';
const models = 'models';
const trainingSamples = 'training-samples';
const trainingSampleAge = 'by-age-and-size';
const trainingCacheBytes = 48 * 1024 * 1024;
// This salt identifies the authored scene input layout. Keep saved assets
// compatible when only the trainer changes. Local training artifacts are
// separately versioned by the training and sampling revisions below.
const sceneInputRevision = '4c94571f885325e69e73e846db1a415b127cc00909bc487406d9d16168c5e14d';
const trainingCacheRevision = 'probe-placement-triangle-irradiance-v7';
// Preserve dense and explicitly bound assets. The Worker checks its sampling
// recipe separately so an old uniform corpus cannot silently skip refinement.
const localFitRevision = 'residual-sampling-v2';

// Old MLP assets can still be refined. Their labels and trained models must
// never replace local transport data for the same authored scene.
export function trainingCacheKey (key: string, localTransport: boolean): string {
    return localTransport ? `${localTransportFormat}:${key}` : key;
}

export const trainingOptions = {
    // The wider position coverage helps capture changes in diffuse bounce between nearby lamp poses.
    omni: { trainingCount: 640, heldoutCount: 24, epochs: 420, seed: 4211 },
    spot: { trainingCount: 512, heldoutCount: 24, epochs: 280, seed: 4211 },
    directional: { trainingCount: 192, heldoutCount: 24, epochs: 220, seed: 4211 },
};

export enum NeuralProbeTrainingQuality {
    Auto,
    Fast,
    Detailed,
}

export interface ProbeTrainingOptions {
    trainingCount: number;
    heldoutCount: number;
    epochs: number;
    seed: number;
    adaptiveSampling?: boolean;
    maximumBounces?: number;
}

export type ProbeTrainingRecipes = Record<ProbeLightKind, ProbeTrainingOptions>;

export const maxNeuralProbeTrainingPoses = 2048;

export function getProbeTrainingRecipes (quality = NeuralProbeTrainingQuality.Auto, maxPoses = 0, maximumBounces = 3): ProbeTrainingRecipes {
    const posesOverride = Number.isFinite(maxPoses) && maxPoses > 0
        ? Math.min(maxNeuralProbeTrainingPoses, Math.max(32, Math.round(maxPoses))) : 0;
    const fast = quality === NeuralProbeTrainingQuality.Fast;
    const detailed = quality === NeuralProbeTrainingQuality.Detailed;
    const poseScale = fast ? 0.5 : detailed ? 1.6 : 1;
    const getRecipe = (kind: ProbeLightKind): ProbeTrainingOptions => {
        const base = trainingOptions[kind];
        return {
            ...base,
            trainingCount: posesOverride || Math.round(base.trainingCount * poseScale),
            epochs: fast ? Math.round(base.epochs * 0.7) : base.epochs,
            adaptiveSampling: kind === 'omni' && !fast,
            // Omit the historical default to preserve serialized source keys.
            ...(maximumBounces !== 3 && { maximumBounces }),
        };
    };
    return { omni: getRecipe('omni'), spot: getRecipe('spot'), directional: getRecipe('directional') };
}

const layouts: Record<ProbeLightKind, { format: string; input: number; hidden: number }> = {
    omni: { format: neuralProbeModelFormat, input: 3, hidden: 18 },
    spot: { format: neuralProbeSpotModelFormat, input: 8, hidden: 48 },
    directional: { format: neuralProbeDirectionalModelFormat, input: 3, hidden: 32 },
};

export async function sceneModelKeys (
    scene: ProbeSceneSnapshot,
    placement: ProbePlacement,
    kinds: readonly ProbeLightKind[],
    subtle = globalThis.crypto?.subtle,
    recipes = getProbeTrainingRecipes(),
): Promise<Map<ProbeLightKind, string>> {
    if (!subtle) throw new Error('SHA-256 is unavailable in this environment.');
    const hashes = await Promise.all([scene.positions, scene.albedos, scene.twoSided].map(
        async (array) => Array.from(new Uint8Array(await subtle.digest('SHA-256', array)))
            .map((x) => x.toString(16).padStart(2, '0')).join(''),
    ));
    const keys = await Promise.all(kinds.map(async (kind): Promise<[ProbeLightKind, string]> => {
        const recipe = JSON.stringify([sceneInputRevision, layouts[kind].format, scene.lightDomain,
            placement, recipes[kind], hashes]);
        const address = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(recipe)));
        return [kind, Array.from(address).map((x) => x.toString(16).padStart(2, '0')).join('')];
    }));
    return new Map(keys);
}

/** Validate the layout before decoding a potentially large serialized payload. */
export function probeModelWeightCount (
    kind: ProbeLightKind,
    count: number,
    modelFormat: unknown,
    activation: unknown,
    layers: readonly number[],
): number {
    const { format, input, hidden } = layouts[kind];
    if (!Array.isArray(layers) || layers.length !== 4 || layers[0] !== input || layers[3] !== count * 27) return 0;
    if (modelFormat === localTransportFormat) {
        const [, nodes, stride] = layers;
        if (kind === 'directional' || activation !== 'local-transport' || !Number.isSafeInteger(nodes)
            || count > 128 || nodes < 1 || nodes > count * 128 || stride !== localStride) return 0;
        return nodes * stride;
    }
    if (modelFormat !== format || activation !== 'tanh' || layers[1] !== hidden || layers[2] !== hidden) return 0;
    return hidden * (input + 1) + (hidden + count * 27) * (hidden + 1);
}

export function isProbeModel (artifact: ProbeModel | undefined, placement: ProbePlacement, kind: ProbeLightKind): artifact is ProbeModel {
    if (!artifact) return false;
    const { count, min, max } = placement;
    const { input } = layouts[kind];
    const weightCount = probeModelWeightCount(kind, count, artifact.format, artifact.activation, artifact.layers);
    const positions = artifact.placement?.positions;
    return weightCount > 0
        && (artifact.lightKind ?? 'omni') === kind
        && artifact.probeCount === count
        && artifact.probeStride === 27 && artifact.output === 'incident-radiance-sh-rgb'
        && artifact.inputCenter?.length === input && artifact.inputCenter.every(Number.isFinite)
        && artifact.inputScale?.length === input && artifact.inputScale.every((value) => Number.isFinite(value) && value > 0)
        && Array.isArray(positions) && positions.length === count
        && positions.every((point) => point.length === 3 && point.every((x, i) => Number.isFinite(x) && x >= min[i] && x <= max[i]))
        && artifact.weights instanceof Float32Array
        && artifact.weights.length === weightCount
        && (artifact.format === localTransportFormat
            ? validateLocalTransport(artifact.weights, count, artifact.layers)
            : artifact.weights.every(Number.isFinite));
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
