import { modelFormat, layerSizes, weightCount } from './model-format.mjs';

export async function sceneModelKey(geometry, trainingOptions, placement) {
    const data = new TextEncoder().encode(JSON.stringify([modelFormat, geometry, trainingOptions, placement]));
    const hash = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
}

function validateArtifact(artifact, probeCount) {
    const widths = layerSizes(probeCount);
    const positions = artifact?.placement?.positions;
    return Array.isArray(positions)
        && positions.length === probeCount
        && positions.every(point => Array.isArray(point) && point.length === 3 && point.every(Number.isFinite))
        && artifact?.format === modelFormat
        && artifact.probeCount === probeCount
        && artifact.layers?.join(',') === widths.join(',')
        && artifact.weights instanceof Float32Array
        && artifact.weights.length === weightCount(widths)
        && artifact.weights.every(Number.isFinite);
}

export async function openModelCache() {
    const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('cocos-neural-light-game', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('weights');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('权重缓存数据库被另一个页面占用。'));
    });

    function requestCache(mode, operation) {
        return new Promise((resolve, reject) => {
            const transaction = db.transaction('weights', mode);
            const request = operation(transaction.objectStore('weights'));
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = transaction.onerror = () => reject(transaction.error ?? request.error);
        });
    }
    return {
        async load(key, probeCount) {
            const value = await requestCache('readonly', store => store.get(key));
            return validateArtifact(value, probeCount) ? value : null;
        },
        async save(key, value, probeCount) {
            if (!validateArtifact(value, probeCount)) throw new Error('权重文件格式无效。');
            await requestCache('readwrite', store => store.put(value, key));
        },
        close() { db.close(); },
    };
}
