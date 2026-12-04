/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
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

import { director } from '../../game/director';
import { Layers } from '../../scene-graph/layers';
import { warn as debugWarn } from '../../core/platform/debug';

/**
 * @en Minimal read-only view of a render camera. Only public fields are read; the guard never
 * touches `camera.pipelineSettings`, never adds/removes components and never writes any camera.
 * @zh 渲染相机的只读最小视图。只读公开字段：本守卫不碰 `camera.pipelineSettings`，不增删组件，
 * 也不写任何相机。
 */
export interface DrsCameraLike {
    visibility?: number;
    window?: { renderWindowId?: number } | null;
    scene?: unknown;
    node?: { name?: string } | null;
}

/** @en Returns the cameras that will be rendered this frame, or null when unavailable. */
export type DrsCameraListProvider = () => readonly DrsCameraLike[] | null | undefined;

/** @en One render window shared by several full-pipeline (3D) cameras. */
export interface MultiCameraWindowInfo {
    renderWindowId: number;
    count: number;
    names: string[];
}

/** @en Result of one read-only DRS guard check. */
export interface MultiCameraDrsStatus {
    /** true when at least one window has more than one full-pipeline (3D) camera. */
    blocked: boolean;
    windows: MultiCameraWindowInfo[];
}

const NOT_BLOCKED: MultiCameraDrsStatus = { blocked: false, windows: [] };

/**
 * @en Reads the camera list the thermal resolution lever must respect. `director.root.cameraList`
 * is rebuilt once per frame right before the pipeline builds its camera configs, so it is the same
 * list the pipeline sees. Any problem (root not ready, field renamed) degrades silently to "no
 * camera information" and the guard then allows downscaling, so thermal never breaks the frame loop.
 * @zh 读取温控分辨率杠杆必须遵守的相机列表。`director.root.cameraList` 每帧在管线构建相机配置前重建，
 * 与管线看到的列表一致。任何异常（root 未就绪、字段改名）都静默降级为"拿不到相机信息"，此时守卫放行
 * 降分辨率，保证温控永远不会打断帧循环。
 */
function defaultCameraList (): readonly DrsCameraLike[] | null {
    const root = director.root;
    if (!root || !Array.isArray(root.cameraList)) {
        return null;
    }
    return root.cameraList as unknown as readonly DrsCameraLike[];
}

/**
 * @en Read-only multi-camera DRS guard. A render window shared by several full-pipeline (3D)
 * cameras must keep the native resolution: the per-camera DRS composite pass clears the whole window
 * (`LoadOp.CLEAR`) and would erase the other cameras' output. The guard only answers "may the
 * resolution lever go below 1.0 right now?"; it never modifies cameras.
 * @zh 只读的多相机 DRS 守卫。同一渲染窗口上有多台完整管线（3D）相机时必须保持原生分辨率：per-camera
 * 的 DRS 合成 pass 会清整窗（`LoadOp.CLEAR`），抹掉其他相机的画面。守卫只回答"现在能不能把分辨率
 * 杠杆降到 1.0 以下"，从不修改相机。
 */
export class MultiCameraDrsGuard {
    private _warned = false;

    constructor (private readonly _getCameras: DrsCameraListProvider = defaultCameraList) {
    }

    /**
     * @en Groups the current full-pipeline (3D) cameras by render window. The predicate is exactly the
     * builtin pipeline's: `(camera.visibility & Layers.Enum.DEFAULT) !== 0`. Cameras without a scene or
     * a window are skipped (the pipeline skips them too). Never throws.
     * @zh 按渲染窗口归类当前的完整管线（3D）相机，判据与内置管线完全一致：
     * `(camera.visibility & Layers.Enum.DEFAULT) !== 0`。没有 scene / window 的相机跳过（管线也跳过）。
     * 不会抛异常。
     */
    public check (): MultiCameraDrsStatus {
        let cameras: readonly DrsCameraLike[] | null | undefined;
        try {
            cameras = this._getCameras();
        } catch (e) {
            return NOT_BLOCKED;
        }
        if (!Array.isArray(cameras) || cameras.length === 0) {
            return NOT_BLOCKED;
        }
        const list = cameras as readonly DrsCameraLike[];
        const perWindow = new Map<number, MultiCameraWindowInfo>();
        for (const camera of list) {
            if (!camera || !camera.scene || !camera.window) {
                continue;
            }
            const id = camera.window.renderWindowId;
            if (typeof id !== 'number' || !Number.isFinite(id)) {
                continue;
            }
            const visibility = typeof camera.visibility === 'number' ? camera.visibility : 0;
            if ((visibility & Layers.Enum.DEFAULT) === 0) {
                continue;
            }
            let info = perWindow.get(id);
            if (!info) {
                info = { renderWindowId: id, count: 0, names: [] };
                perWindow.set(id, info);
            }
            info.count += 1;
            info.names.push(camera.node && typeof camera.node.name === 'string' ? camera.node.name : '(unnamed camera)');
        }
        const windows: MultiCameraWindowInfo[] = [];
        perWindow.forEach((info): void => {
            if (info.count > 1) {
                windows.push(info);
            }
        });
        return windows.length > 0 ? { blocked: true, windows } : NOT_BLOCKED;
    }

    /** @en Convenience for the write path: whether the resolution lever may go below 1.0 right now. */
    public allowsDownscale (): boolean {
        return !this.check().blocked;
    }

    /**
     * @en Warns once (English, runtime copy) when the resolution lever is disabled by the guard.
     * @returns whether the warning was actually emitted on this call.
     * @zh 分辨率杠杆被守卫拦下时告警一次（英文，运行期文案）。返回本次是否真的打了告警。
     */
    public warnBlockedOnce (status: MultiCameraDrsStatus): boolean {
        if (this._warned || !status.blocked || status.windows.length === 0) {
            return false;
        }
        this._warned = true;
        const first = status.windows[0];
        debugWarn(`[Thermal] Window ${first.renderWindowId} has ${first.count} full-pipeline (3D) cameras `
            + `[${first.names.join(', ')}]: the thermal resolution lever is disabled for that window, because the DRS `
            + 'composite pass clears the whole window and would erase the other cameras\' output. '
            + 'The frame-rate lever is unaffected.');
        return true;
    }

    /** @internal Test-only: clears the one-shot warning latch. */
    public resetWarning (): void {
        this._warned = false;
    }
}
