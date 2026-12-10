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

import { serializeProbeModels } from './model-asset';
import type { ProbeModel } from './types';

const route = '/neural-probe-model';

export interface ProbeModelEditorReference {
    uuid: string;
    url: string;
}

export function isLocalCreatorPreview (): boolean {
    return typeof window !== 'undefined' && typeof fetch === 'function'
        && ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
}

export async function saveProbeModelsInCreator (
    target: { sceneUuid: string; nodeUuid: string; componentUuid: string },
    models: readonly ProbeModel[],
    current: () => boolean,
): Promise<ProbeModelEditorReference | null> {
    if (!isLocalCreatorPreview()) return null;

    const session = await fetch(`${route}/session`, { mode: 'same-origin', cache: 'no-store' }).catch(() => null);
    if (!session?.ok || !session.headers.get('content-type')?.includes('application/json') || !current()) return null;
    const config = await session.json() as { token?: unknown; sourceKeyVersion?: unknown } | null;
    if (typeof config?.token !== 'string' || !config.token || !current()) return null;
    if (models.some((model) => model.sourceKey !== undefined) && config.sourceKeyVersion !== 1) {
        throw new Error('Creator is using an older model save extension. Enable the bundled extension and reopen Preview.');
    }

    const response = await fetch(`${route}/save`, {
        method: 'POST',
        mode: 'same-origin',
        headers: { 'Content-Type': 'text/plain;charset=utf-8', 'X-Neural-Probe-Token': config.token },
        body: JSON.stringify({ ...target, model: serializeProbeModels(models) }),
    });
    const result = await response.json() as { uuid?: unknown; url?: unknown; error?: unknown } | null;
    if (!response.ok || typeof result?.uuid !== 'string' || typeof result.url !== 'string') {
        throw new Error(typeof result?.error === 'string' ? result.error : 'Creator could not save the neural probe model.');
    }
    return { uuid: result.uuid, url: result.url };
}
