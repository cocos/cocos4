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

import { JSB } from 'internal:constants';
import { MeshRenderer } from '../../3d/framework/mesh-renderer';
import { ReflectionProbeType } from '../../3d/reflection-probe/reflection-probe-enum';
import { ReflectionProbeManager } from '../../3d/reflection-probe/reflection-probe-manager';
import { RenderTexture } from '../../asset/assets/render-texture';
import { CCObjectFlags, Vec3, isValid, warn } from '../../core';
import { ccclass, disallowMultiple, displayName, editable, menu, serializable, type } from '../../core/data/decorators';
import { director } from '../../game/director';
import { API } from '../../gfx/base/define';
import { Camera } from '../../misc/camera-component';
import { ProbeType, ReflectionProbe } from '../../render-scene/scene/reflection-probe';
import type { Model } from '../../render-scene/scene/model';
import { Component } from '../../scene-graph/component';
import { Node } from '../../scene-graph/node';

interface MirrorCapture {
    probe: ReflectionProbe;
    cameraNode: Node;
    texture: RenderTexture;
    receiver: MeshRenderer;
    model: Model;
    previousType: ReflectionProbeType;
    previousBakeFlag: boolean;
    normal: Vec3;
}

// Half resolution with a cap keeps the additional camera pass affordable at high screen DPI.
const captureScale = 0.5;
const captureMaxEdge = 720;

/**
 * @experimental
 * Captures a planar mirror on WebGL2 and WebGPU for one explicit, opaque mesh using the active scene lighting.
 * Put this component on a node whose local +Y axis is the mirror plane's normal.
 * Use a Standard material with low roughness on the receiver.
 */
@ccclass('cc.NeuralPlanarMirror')
@menu('Rendering/NeuralPlanarMirror')
@disallowMultiple
export class NeuralPlanarMirror extends Component {
    @serializable
    @editable
    @displayName('Enable Reflection')
    public enableReflection = false;

    @serializable
    @editable
    @type(Camera)
    @displayName('Source Camera')
    public sourceCamera: Camera | null = null;

    @serializable
    @editable
    @type(MeshRenderer)
    @displayName('Mirror Receiver')
    public receiver: MeshRenderer | null = null;

    private _capture: MirrorCapture | null = null;

    /** The allocated texture while the mirror is active. Supports diagnostics and capture comparisons. */
    public get reflectionTexture (): RenderTexture | null {
        return this._capture?.texture ?? null;
    }

    protected lateUpdate (): void {
        if (JSB || !this.enableReflection) {
            this.releaseCapture();
            return;
        }
        const source = this.sourceCamera;
        const receiver = this.receiver ?? this.getComponent(MeshRenderer);
        const model = receiver?.model;
        const scene = this.node.scene;
        const device = director.root?.device;
        if (device && device.gfxAPI !== API.WEBGL2 && device.gfxAPI !== API.WEBGPU) {
            this.releaseCapture();
            this.enableReflection = false;
            warn('NeuralPlanarMirror requires WebGL2 or WebGPU. Reflection was skipped.');
            return;
        }
        if (!scene || !device
            || !isValid(source, true) || !source.enabledInHierarchy || source.node.scene !== scene
            || !isValid(receiver, true) || !receiver.enabledInHierarchy || receiver.node.scene !== scene
            || !model?.worldBounds) {
            this.releaseCapture();
            return;
        }

        if (this._capture && (this._capture.receiver !== receiver || this._capture.model !== model)) {
            this.releaseCapture();
        }

        const camera = source.camera;
        if (!camera.width || !camera.height) {
            this.releaseCapture();
            return;
        }
        const maxEdge = Math.min(captureMaxEdge, device.capabilities.maxTextureSize || captureMaxEdge);
        const scale = Math.min(captureScale, maxEdge / Math.max(camera.width, camera.height));
        const width = Math.max(1, Math.floor(camera.width * scale));
        const height = Math.max(1, Math.floor(camera.height * scale));

        if (!this._capture) {
            // An authored planar receiver remains owned by its existing probe.
            if (receiver.bakeSettings.reflectionProbe === ReflectionProbeType.PLANAR_REFLECTION) return;
            try {
                this.createCapture(receiver, model, width, height);
            } catch (error) {
                this.releaseCapture();
                this.enableReflection = false;
                warn('NeuralPlanarMirror could not initialize its reflection capture.', error);
                return;
            }
        }

        const { probe, texture, normal } = this._capture!;
        const manager = ReflectionProbeManager.probeManager;
        if (texture.width !== width || texture.height !== height) {
            texture.resize(width, height);
            manager.updatePlanarMap(probe, texture.getGFXTexture());
        }
        if (!Vec3.equals(normal, this.node.up)) {
            normal.set(this.node.up);
            manager.updateProbeData();
        }
        probe.visibility = source.visibility;
        probe.renderPlanarReflection(camera);
    }

    protected onDisable (): void {
        this.releaseCapture();
    }

    private createCapture (receiver: MeshRenderer, model: Model, width: number, height: number): void {
        const manager = ReflectionProbeManager.probeManager;
        const cameraNode = new Node('Neural Planar Reflection Camera');
        cameraNode.hideFlags |= CCObjectFlags.DontSave | CCObjectFlags.HideInHierarchy;
        const probe = new ReflectionProbe(manager.getNewReflectionProbeId());
        const texture = new RenderTexture();
        probe.realtimePlanarTexture = texture;
        this._capture = {
            probe,
            cameraNode,
            texture,
            receiver,
            model,
            previousType: receiver.bakeSettings.reflectionProbe,
            previousBakeFlag: receiver.bakeSettings.bakeToReflectionProbe,
            normal: Vec3.clone(this.node.up),
        };

        this.node.scene.addChild(cameraNode);
        probe.initialize(this.node, cameraNode);
        probe.probeType = ProbeType.PLANAR;
        texture.reset({ width, height });
        manager.register(probe, receiver);
        receiver.bakeSettings.bakeToReflectionProbe = false;
        receiver.bakeSettings.reflectionProbe = ReflectionProbeType.PLANAR_REFLECTION;
        manager.selectPlanarReflectionProbe(model);
    }

    private releaseCapture (): void {
        if (!this._capture) return;
        const { probe, cameraNode, receiver, model, previousType, previousBakeFlag } = this._capture;
        this._capture = null;
        const manager = ReflectionProbeManager.probeManager;
        if (isValid(receiver, true)) {
            if (receiver.model === model) manager.clearPlanarReflectionMap(probe);
            if (receiver.bakeSettings.reflectionProbe === ReflectionProbeType.PLANAR_REFLECTION) {
                receiver.bakeSettings.reflectionProbe = previousType;
            }
            if (!receiver.bakeSettings.bakeToReflectionProbe) receiver.bakeSettings.bakeToReflectionProbe = previousBakeFlag;
        }
        manager.unregister(probe);
        probe.destroy();
        cameraNode.destroy();
        manager.onUpdateProbes();
    }
}
