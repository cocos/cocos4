/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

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

import { EDITOR_NOT_IN_PREVIEW } from 'internal:constants';
import assetManager from '../../../asset/asset-manager/asset-manager';
import { BufferAsset } from '../../../asset/assets/buffer-asset';
import { warn } from '../../../core';
import { director } from '../../../game/director';
import type { Scene } from '../../../scene-graph/scene';
import type { AutomaticProbeCorrectionResult } from './automatic-probe-correction';
import type { ProbeModelEditorReference } from './creator-preview';
import { serializeProbeModels } from './model-asset';
import type { ProbeModel } from './types';

const folder = 'db://assets/NeuralProbeModels';

export interface SceneViewProbeBinding {
    current(): boolean;
    bind(): () => void;
}

interface SceneSaveCandidate {
    scene: Scene;
    prepare: () => Promise<SceneViewProbeBinding | null>;
    persistent?: boolean;
}

interface CreatorSceneFacadeManager {
    getCurrentFacade(): { modeName: string };
    saveScene(asNew?: boolean): Promise<boolean>;
}

interface SceneViewProbeSurfaceCacheSave {
    scene: Scene;
    componentUuid: string;
    prepare(): Promise<{ cache: ArrayBuffer; current(): boolean } | null>;
    getAsset(): BufferAsset | null;
    bind(asset: BufferAsset | null): void;
}

interface SceneViewProbeAssetOwner {
    sceneUuid: string;
    componentUuid: string;
}

interface CreatorBufferFactory {
    from(buffer: ArrayBuffer): Uint8Array;
}

const pendingSceneAssets = new Set<SceneSaveCandidate>();
let wrappedManager: CreatorSceneFacadeManager | undefined;

/** Creator 3.8 Scene View adapter for File > Save and the native Save shortcut. */
export function deferSceneViewProbeSave (candidate: SceneSaveCandidate): (() => void) | null {
    if (!EDITOR_NOT_IN_PREVIEW) return null;
    const manager = (globalThis.cce as { SceneFacadeManager?: CreatorSceneFacadeManager } | undefined)?.SceneFacadeManager;
    if (typeof manager?.saveScene !== 'function' || typeof manager.getCurrentFacade !== 'function') return null;
    if (manager !== wrappedManager) {
        const nativeSave = manager.saveScene.bind(manager);
        let saveTail = Promise.resolve();
        manager.saveScene = (asNew): Promise<boolean> => {
            const scene = director.getScene();
            const facade = manager.getCurrentFacade();
            const targets = Array.from(pendingSceneAssets).filter((entry) => entry.scene === scene);
            if (asNew || facade?.modeName !== 'general' || !targets.length) return nativeSave(asNew);

            const sameScene = (): boolean => director.getScene() === scene && manager.getCurrentFacade() === facade;
            const save = saveTail.then(async () => {
                if (!sameScene()) return false;
                const prepared = await Promise.all(targets.map(async (entry) => {
                    if (!pendingSceneAssets.has(entry)) return null;
                    try {
                        const binding = await entry.prepare();
                        return binding ? { entry, binding } : null;
                    } catch (error) {
                        warn(error);
                        return null;
                    }
                }));
                if (!sameScene()) return false;

                const applied: { entry: SceneSaveCandidate; rollback: () => void }[] = [];
                let saved = false;
                try {
                    // Finish on this turn, before the native serializer reads the bound assets.
                    for (const item of prepared) {
                        if (!item || !pendingSceneAssets.has(item.entry) || !item.binding.current()) continue;
                        applied.push({ entry: item.entry, rollback: item.binding.bind() });
                    }
                    saved = await nativeSave(asNew);
                    return saved;
                } finally {
                    for (const { entry, rollback } of applied.reverse()) {
                        if (!saved) rollback();
                        else if (!entry.persistent) pendingSceneAssets.delete(entry);
                    }
                }
            });
            saveTail = save.then(() => undefined, () => undefined);
            return save;
        };
        wrappedManager = manager;
    }

    pendingSceneAssets.add(candidate);
    return (): void => { pendingSceneAssets.delete(candidate); };
}

/** Prepare and persist the current binary cache through the normal Scene View save transaction. */
export function deferSceneViewProbeSurfaceCacheSave (options: SceneViewProbeSurfaceCacheSave): (() => void) | null {
    const { scene, componentUuid } = options;
    return deferSceneViewProbeSave({
        scene,
        persistent: true,
        async prepare (): Promise<SceneViewProbeBinding | null> {
            const sceneUuid = scene.uuid;
            if (!sceneUuid || director.getScene() !== scene) return null;
            const sceneAsset = await Editor.Message.request('asset-db', 'query-asset-info', sceneUuid);
            if (typeof sceneAsset?.url !== 'string' || !sceneAsset.url.endsWith('.scene') || director.getScene() !== scene) return null;

            const previous = options.getAsset();
            const prepared = await options.prepare();
            if (!prepared) return null;
            const current = (): boolean => director.getScene() === scene && scene.uuid === sceneUuid
                && options.getAsset() === previous && prepared.current();
            if (!current() || !prepared.cache.byteLength || (previous?.validate() && sameBytes(previous.buffer(), prepared.cache))) return null;
            const imported = await importSceneViewProbeSurfaceCache({ sceneUuid, componentUuid }, prepared.cache, current);
            if (!imported || !current()) return null;

            const asset = await new Promise<BufferAsset>((resolve, reject) => {
                assetManager.loadAny<BufferAsset>(imported.uuid, (error, value) => {
                    if (error || !(value instanceof BufferAsset) || !value.validate() || !sameBytes(value.buffer(), prepared.cache)) {
                        reject(error ?? new Error('Creator did not import the expected Surface Cache bytes.'));
                    } else resolve(value);
                });
            });
            if (!current()) return null;
            return {
                current,
                bind (): () => void {
                    options.bind(asset);
                    return (): void => { if (options.getAsset() === asset) options.bind(previous); };
                },
            };
        },
    });
}

function sameBytes (a: ArrayBuffer, b: ArrayBuffer): boolean {
    if (a === b) return true;
    if (a.byteLength !== b.byteLength) return false;
    const left = new Uint8Array(a);
    const right = new Uint8Array(b);
    for (let i = 0; i < left.length; ++i) if (left[i] !== right[i]) return false;
    return true;
}

export function getSceneViewSubtleCrypto (): SubtleCrypto | undefined {
    if (globalThis.crypto?.subtle) return globalThis.crypto.subtle;
    if (!EDITOR_NOT_IN_PREVIEW) return undefined;
    // Creator's packages:// Scene View may expose Node crypto but not Web Crypto.
    const host = globalThis as typeof globalThis & { require?: (module: string) => { webcrypto?: Crypto } };
    try {
        return host.require?.('node:crypto')?.webcrypto?.subtle;
    } catch {
        return undefined;
    }
}

/** Import an immutable model through Creator's own AssetDB. The caller owns the scene edit. */
export async function importSceneViewProbeAsset (
    owner: SceneViewProbeAssetOwner,
    models: readonly ProbeModel[],
    current: () => boolean,
): Promise<ProbeModelEditorReference | null> {
    if (!EDITOR_NOT_IN_PREVIEW || !current()) return null;
    return importNeuralAsset('scene-view', JSON.stringify({ ...serializeProbeModels(models), owner }), current);
}

export async function importSceneViewProbeCorrection (
    owner: SceneViewProbeAssetOwner,
    asset: AutomaticProbeCorrectionResult['asset'],
    current: () => boolean,
): Promise<ProbeModelEditorReference | null> {
    if (!asset.models.length) return null;
    return importNeuralAsset('local-correction', JSON.stringify({ ...asset, owner }), current);
}

export async function importSceneViewProbeSurfaceCache (
    owner: SceneViewProbeAssetOwner,
    cache: ArrayBuffer,
    current: () => boolean,
): Promise<ProbeModelEditorReference | null> {
    if (!EDITOR_NOT_IN_PREVIEW || !current() || !cache.byteLength) return null;
    const name = `surface-cache-${owner.sceneUuid}-${owner.componentUuid}`.replace(/[^\w-]/g, '_');
    return importNeuralAsset(name, cache, current);
}

async function importNeuralAsset (name: string, content: string | ArrayBuffer, current: () => boolean): Promise<ProbeModelEditorReference | null> {
    if (!EDITOR_NOT_IN_PREVIEW || !current()) return null;
    const binary = typeof content !== 'string';
    const subtle = getSceneViewSubtleCrypto();
    const bytes = subtle ? new Uint8Array(await subtle.digest('SHA-256', binary ? content : new TextEncoder().encode(content))) : null;
    const key = bytes ? Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const url = `${folder}/${name}-${key}.${binary ? 'bin' : 'json'}`;
    const existing = await Editor.Message.request('asset-db', 'query-asset-info', url);
    if (!current()) return null;
    if (bytes && typeof existing?.uuid === 'string') return { uuid: existing.uuid, url };
    if (!await Editor.Message.request('asset-db', 'query-asset-info', folder)) {
        if (!current()) return null;
        // Another volume can create the same folder while this import is pending.
        try {
            await Editor.Message.request('asset-db', 'create-asset', folder, null);
        } catch (error) {
            if (!await Editor.Message.request('asset-db', 'query-asset-info', folder)) throw error;
        }
    }
    if (!current()) return null;
    let data: string | Uint8Array;
    if (binary) {
        // Creator's public AssetDB API takes a Node Buffer for binary asset contents.
        const host = globalThis as typeof globalThis & {
            Buffer?: CreatorBufferFactory;
            require?: (module: string) => { Buffer?: CreatorBufferFactory };
        };
        const ctor = host.Buffer ?? host.require?.('node:buffer')?.Buffer;
        if (!ctor) throw new Error('Creator Scene View cannot write a binary Surface Cache asset.');
        data = ctor.from(content);
    } else data = content;
    const asset = await Editor.Message.request('asset-db', 'create-asset', url, data, { overwrite: false, rename: false });
    if (typeof asset?.uuid !== 'string') throw new Error('Creator could not import the probe asset.');
    return { uuid: asset.uuid, url };
}
