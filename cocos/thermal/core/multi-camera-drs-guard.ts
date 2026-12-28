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
import { ClearFlagBit } from '../../gfx/base/define';
import { Layers } from '../../scene-graph/layers';
import { warn as debugWarn } from '../../core/platform/debug';

/**
 * @en The bits that mean "this camera clears the window's color". It is exactly the builtin
 * pipeline's predicate (`forwardNeedClearColor()` in builtin-pipeline.ts): the COLOR bit plus the
 * skybox bit (`ClearFlagBit.STENCIL << 1` === `SkyBoxFlagValue.VALUE`). A `ClearFlag.SKYBOX` camera
 * clears color with the skybox, so the DRS composite pass' full-window CLEAR erases nothing and the
 * resolution lever is safe there. Reading only `ClearFlagBit.COLOR` would misclassify every
 * skybox camera — including the default 3D scene template (`_clearFlags: 14`).
 * @zh "这台相机会清窗口颜色"的位掩码。与内置管线 `forwardNeedClearColor()` 完全同源：COLOR 位 +
 * 天空盒位（`ClearFlagBit.STENCIL << 1` === `SkyBoxFlagValue.VALUE`）。`ClearFlag.SKYBOX` 的相机
 * 用天空盒清了颜色，DRS 收尾 pass 的整窗 CLEAR 擦不掉任何东西，分辨率杠杆在那里是安全的。
 * 只看 `ClearFlagBit.COLOR` 会把所有天空盒相机误判成"不清色"——包括默认 3D 场景模板
 * （`_clearFlags: 14`）。
 */
const CLEARS_COLOR_MASK = ClearFlagBit.COLOR | (ClearFlagBit.STENCIL << 1);

/**
 * @en Minimal read-only view of a render camera. Only public fields are read; the guard never
 * touches `camera.pipelineSettings`, never adds/removes components and never writes any camera.
 * @zh 渲染相机的只读最小视图。只读公开字段：本守卫不碰 `camera.pipelineSettings`，不增删组件，
 * 也不写任何相机。
 */
export interface DrsCameraLike {
    visibility?: number;
    /**
     * @en The camera's clear flags (`camera.clearFlag`). A camera whose flags do not include
     * {@link CLEARS_COLOR_MASK} draws on top of what is already in the window.
     * @zh 相机的清屏标志（`camera.clearFlag`）。标志位里不含 {@link CLEARS_COLOR_MASK} 的相机，
     * 是在窗口已有内容上叠加。
     */
    clearFlag?: number;
    window?: { renderWindowId?: number } | null;
    scene?: unknown;
    node?: { name?: string } | null;
}

/** @en Returns the cameras that will be rendered this frame, or null when unavailable. */
export type DrsCameraListProvider = () => readonly DrsCameraLike[] | null | undefined;

/** @en One render window whose resolution lever must stay at 1.0. */
export interface MultiCameraWindowInfo {
    renderWindowId: number;
    count: number;
    names: string[];
    /**
     * @en true when at least one full-pipeline camera in this window does not clear color, i.e. it
     * draws on top of content that is already there (2D background, UI, the page behind a
     * transparent canvas). The DRS composite pass clears the whole window, so such a camera must
     * not be scaled either — even when it is the only camera in the window.
     * @zh 该窗口里至少有一台完整管线相机不要求清色，即它要叠在已有内容（2D 背景、UI、透明画布
     * 后面的页面）上画。DRS 的收尾 pass 会清整窗，所以这种相机即便窗口里只有它一台也不能缩放。
     */
    needsExistingColor: boolean;
}

/** @en Result of one read-only DRS guard check. */
export interface MultiCameraDrsStatus {
    /**
     * @en true when at least one window has more than one full-pipeline (3D) camera, or a full-pipeline
     * camera that does not clear color.
     * @zh 至少一个窗口里有多台完整管线（3D）相机，或有一台不清色的完整管线相机时为 true。
     */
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
 * @en Read-only DRS guard. The per-camera DRS composite pass clears the whole window
 * (`LoadOp.CLEAR`), so the resolution lever must stay at 1.0 whenever that would erase something:
 * either the window is shared by several full-pipeline (3D) cameras, or a full-pipeline camera does
 * not clear color and therefore draws on top of what is already there (a 2D background, the UI pass,
 * the page behind a transparent canvas). The guard only answers "may the resolution lever go below
 * 1.0 right now?"; it never modifies cameras.
 * @zh 只读的 DRS 守卫。per-camera 的 DRS 合成 pass 会清整窗（`LoadOp.CLEAR`），所以只要会擦掉东西，
 * 分辨率杠杆就必须停在 1.0：要么同一窗口上有多台完整管线（3D）相机，要么某台完整管线相机不清色、
 * 因而是在已有内容（2D 背景、UI、透明画布后面的页面）上叠加。守卫只回答"现在能不能把分辨率杠杆
 * 降到 1.0 以下"，从不修改相机。
 */
export class MultiCameraDrsGuard {
    private _warned = false;

    constructor (private readonly _getCameras: DrsCameraListProvider = defaultCameraList) {
    }

    /**
     * @en Groups the current full-pipeline (3D) cameras by render window. The camera predicate is
     * exactly the builtin pipeline's: `(camera.visibility & Layers.Enum.DEFAULT) !== 0`. A window is
     * reported when it has more than one such camera, or when one of them does not clear color — that
     * camera is drawing on top of existing content, and the DRS composite pass would erase it. Cameras
     * without a scene or a window are skipped (the pipeline skips them too); a missing `clearFlag`
     * counts as "clears color", so an incomplete camera description keeps the old behaviour. Never
     * throws.
     * @zh 按渲染窗口归类当前的完整管线（3D）相机，相机判据与内置管线完全一致：
     * `(camera.visibility & Layers.Enum.DEFAULT) !== 0`。窗口里这种相机多于一台，或其中一台不清色时
     * 上报——不清色说明它叠在已有内容上，DRS 合成 pass 会把它擦掉。没有 scene / window 的相机跳过
     * （管线也跳过）；`clearFlag` 缺失按"会清色"处理，保证描述不全的相机维持旧行为。不会抛异常。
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
                info = { renderWindowId: id, count: 0, names: [], needsExistingColor: false };
                perWindow.set(id, info);
            }
            info.count += 1;
            info.names.push(camera.node && typeof camera.node.name === 'string' ? camera.node.name : '(unnamed camera)');
            // 不含"清色位"（COLOR / 天空盒）= 明确要求保留窗口已有颜色：DRS 收尾 pass 会整窗 CLEAR，
            // 缩放它就会把之前画好的内容（2D 背景 / UI / 透明画布后面的页面）擦掉。
            if (typeof camera.clearFlag === 'number' && (camera.clearFlag & CLEARS_COLOR_MASK) === 0) {
                info.needsExistingColor = true;
            }
        }
        const windows: MultiCameraWindowInfo[] = [];
        perWindow.forEach((info): void => {
            if (info.count > 1 || info.needsExistingColor) {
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
        if (first.count > 1) {
            debugWarn(`[Thermal] Window ${first.renderWindowId} has ${first.count} full-pipeline (3D) cameras `
                + `[${first.names.join(', ')}]: the thermal resolution lever is disabled for that window, because the DRS `
                + 'composite pass clears the whole window and would erase the other cameras\' output. '
                + 'The frame-rate lever is unaffected.');
        } else {
            debugWarn(`[Thermal] Window ${first.renderWindowId}: camera "${first.names[0] ?? '(unnamed camera)'}" `
                + 'does not clear color (it draws on top of existing content): the thermal resolution lever is disabled '
                + 'for that window, because the DRS composite pass clears the whole window and would erase what was '
                + 'already drawn. The frame-rate lever is unaffected.');
        }
        return true;
    }

    /** @internal Test-only: clears the one-shot warning latch. */
    public resetWarning (): void {
        this._warned = false;
    }
}
