/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 http://www.cocos.com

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

import { setClassAttr } from '../../core/data/utils/attribute';
import type { Canvas } from '../framework/canvas';
import { CanvasSpace } from './canvas-root';

interface ProjectModules {
    globalConfigKey: string;
    configs: Record<string, { includeModules: string[] }>;
}

interface ProjectMessages {
    request (channel: 'project', method: 'query-config', group: 'engine', key: 'modules'): Promise<ProjectModules | undefined>;
    addBroadcastListener (event: string, callback: () => void): void;
}

declare const Editor: { Message: ProjectMessages };

/** @engineInternal The scene editor loads all features, regardless of the project's build selection. */
export function installCanvasInspector (ctor: typeof Canvas, messages = typeof Editor !== 'undefined' ? Editor.Message : undefined): void {
    if (!messages?.request) return;
    let world = false;
    let revision = 0;
    function screenOnly (this: Canvas): boolean { return this.space === CanvasSpace.SCREEN; }
    setClassAttr(ctor, 'cameraComponent', 'visible', screenOnly);
    setClassAttr(ctor, 'alignCanvasWithScreen', 'visible', screenOnly);
    // A prefab from a different project must still be convertible back to SCREEN.
    setClassAttr(ctor, 'space', 'visible', function showSpace (this: Canvas): boolean { return world || this.space === CanvasSpace.WORLD; });

    const refresh = (): void => {
        const request = ++revision;
        const applyModules = (modules?: ProjectModules): void => {
            if (request !== revision) return;
            const features = modules?.configs?.[modules.globalConfigKey]?.includeModules;
            world = !!(features?.includes('world-ui') || features?.includes('world-ui-rt'));
            setClassAttr(ctor, 'space', 'tooltip', world ? 'i18n:ENGINE.canvas.space' : 'i18n:ENGINE.canvas.space_disabled');
        };
        messages.request('project', 'query-config', 'engine', 'modules').then(applyModules, () => applyModules());
    };
    refresh();
    messages.addBroadcastListener?.('engine:engine-modules-global-config-changed', refresh);
}
