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
import { warn } from '../../../core';
import { director } from '../../../game/director';
import type { Scene } from '../../../scene-graph/scene';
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
}

interface CreatorSceneFacadeManager {
    getCurrentFacade(): { modeName: string };
    saveScene(asNew?: boolean): Promise<boolean>;
}

const pendingSceneModels = new Set<SceneSaveCandidate>();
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
            const targets = Array.from(pendingSceneModels).filter((entry) => entry.scene === scene);
            if (asNew || facade?.modeName !== 'general' || !targets.length) return nativeSave(asNew);

            const sameScene = (): boolean => director.getScene() === scene && manager.getCurrentFacade() === facade;
            const save = saveTail.then(async () => {
                if (!sameScene()) return false;
                const prepared = await Promise.all(targets.map(async (entry) => {
                    if (!pendingSceneModels.has(entry)) return null;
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
                        if (!item || !pendingSceneModels.has(item.entry) || !item.binding.current()) continue;
                        applied.push({ entry: item.entry, rollback: item.binding.bind() });
                    }
                    saved = await nativeSave(asNew);
                    return saved;
                } finally {
                    for (const { entry, rollback } of applied.reverse()) {
                        if (saved) pendingSceneModels.delete(entry);
                        else rollback();
                    }
                }
            });
            saveTail = save.then(() => undefined, () => undefined);
            return save;
        };
        wrappedManager = manager;
    }

    pendingSceneModels.add(candidate);
    return (): void => { pendingSceneModels.delete(candidate); };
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
    owner: { sceneUuid: string; componentUuid: string },
    models: readonly ProbeModel[],
    current: () => boolean,
): Promise<ProbeModelEditorReference | null> {
    if (!EDITOR_NOT_IN_PREVIEW || !current()) return null;
    const content = JSON.stringify({ ...serializeProbeModels(models), owner });
    const subtle = getSceneViewSubtleCrypto();
    const bytes = subtle ? new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(content))) : null;
    const key = bytes ? Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const url = `${folder}/scene-view-${key}.json`;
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
    const asset = await Editor.Message.request('asset-db', 'create-asset', url, content, { overwrite: false, rename: false });
    if (typeof asset?.uuid !== 'string') throw new Error('Creator could not import the Scene View probe model.');
    return { uuid: asset.uuid, url };
}
