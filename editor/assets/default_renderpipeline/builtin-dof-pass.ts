/*
 Copyright (c) 2021-2024 Xiamen Yaji Software Co., Ltd.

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

import {
    _decorator, assert, CCBoolean, ccenum, CCFloat, CCInteger,
    gfx, Material, renderer, rendering, Vec3, Vec4,
} from 'cc';

import { EDITOR } from 'cc/env';

import {
    BuiltinPipelineSettings,
} from './builtin-pipeline-settings';

import {
    BuiltinPipelinePassBuilder,
} from './builtin-pipeline-pass';

import {
    CameraConfigs,
    getPingPongRenderTarget,
    PipelineConfigs,
    PipelineContext,
} from './builtin-pipeline';

const { ccclass, disallowMultiple, executeInEditMode, menu, property, requireComponent, type } = _decorator;

const { Color, LoadOp, StoreOp } = gfx;
const gaussianHorizontalPass = 'cc-dof-gaussian-x';
const gaussianVerticalPass = 'cc-dof-gaussian-y';
const diskPass = 'cc-dof-gather';

export enum DofFilter {
    Gaussian,
    Disk,
}
ccenum(DofFilter);

function supportsFilterSelection(material: Material): boolean {
    const passes = material.effectAsset?.techniques[material.technique]?.passes;
    return passes?.[0]?.pass === gaussianHorizontalPass
        && passes[1]?.pass === gaussianVerticalPass
        && passes[2]?.pass === diskPass;
}

export interface DofPassConfigs {
    enableDof: boolean;
}

// Cameras on the same window can use different offscreen resolutions.
const dofTargets = new WeakMap<renderer.RenderWindow, Map<number | string, {
    pipeline: rendering.BasicPipeline;
    name: string;
    width: number;
    height: number;
    format: gfx.Format;
}>>();

function ensureDofTarget(ppl: rendering.BasicPipeline, window: renderer.RenderWindow, configs: Readonly<CameraConfigs>): string {
    const { width, height, radianceFormat, offscreenId } = configs;
    let targets = dofTargets.get(window);
    if (!targets) {
        targets = new Map();
        dofTargets.set(window, targets);
    }
    const target = targets.get(offscreenId);
    if (target?.pipeline === ppl && target.width === width && target.height === height && target.format === radianceFormat) {
        return target.name;
    }
    const name = `DofRadiance${offscreenId}`;
    ppl.addRenderTarget(name, radianceFormat, width, height);
    targets.set(offscreenId, { pipeline: ppl, name, width, height, format: radianceFormat });
    return name;
}

@ccclass('BuiltinDepthOfFieldPass')
@menu('Rendering/BuiltinDepthOfFieldPass')
@requireComponent(BuiltinPipelineSettings)
@disallowMultiple
@executeInEditMode
export class BuiltinDepthOfFieldPass extends BuiltinPipelinePassBuilder
    implements rendering.PipelinePassBuilder {
    @property({
        group: { id: 'BuiltinPass', name: 'Pass Settings', style: 'section' },
        type: CCInteger,
    })
    configOrder = 0;
    @property({
        group: { id: 'BuiltinPass', name: 'Pass Settings', style: 'section' },
        type: CCInteger,
    })
    renderOrder = 150;

    @property
    private _enableDof = false;
    @property
    private _material: Material | null = null;
    @property
    private _dofFilter = DofFilter.Disk;
    @property
    private _minRange = 0;
    @property
    private _maxRange = 2;
    @property
    private _blurRadius = 1;
    @property
    private _intensity = 1;
    @property
    private _focusPos = new Vec3(0, 0, 0);

    // DepthOfField
    @property({
        group: { id: 'DepthOfField', name: 'DepthOfField (PostProcessing)', style: 'section' },
        type: CCBoolean,
        visible: true,
    })
    set dofEnable(value: boolean) {
        this._enableDof = value;
        if (EDITOR) {
            this._parent._tryEnableEditorPreview();
        }
    }
    get dofEnable(): boolean {
        return this._enableDof;
    }

    @property({
        group: { id: 'DepthOfField', name: 'DepthOfField (PostProcessing)', style: 'section' },
        type: Material,
        visible: true,
    })
    set dofMaterial(value: Material) {
        if (this._material === value) {
            return;
        }
        this._material = value;
        if (EDITOR) {
            this._parent._tryEnableEditorPreview();
        }
    }
    get dofMaterial(): Material {
        return this._material!;
    }

    @property({
        group: { id: 'DepthOfField', name: 'DepthOfField (PostProcessing)', style: 'section' },
        type: DofFilter,
        visible(this: BuiltinDepthOfFieldPass): boolean {
            return !this._material || supportsFilterSelection(this._material);
        },
    })
    set dofFilter(value: DofFilter) {
        this._dofFilter = value;
        if (EDITOR) {
            this._parent?._tryEnableEditorPreview();
        }
    }
    get dofFilter(): DofFilter {
        return this._dofFilter;
    }

    @property({
        group: { id: 'DepthOfField', name: 'DepthOfField (PostProcessing)', style: 'section' },
        type: CCFloat,
        min: 0,
        visible: true,
    })
    set dofMinRange(value: number) {
        this._minRange = value;
    }
    get dofMinRange(): number {
        return this._minRange;
    }

    @property({
        group: { id: 'DepthOfField', name: 'DepthOfField (PostProcessing)', style: 'section' },
        type: CCFloat,
        min: 0,
        visible: true,
    })
    set dofMaxRange(value: number) {
        this._maxRange = value;
    }
    get dofMaxRange(): number {
        return this._maxRange;
    }

    @property({
        group: { id: 'DepthOfField', name: 'DepthOfField (PostProcessing)', style: 'section' },
        type: CCFloat,
        range: [0.0, 2, 0.01],
        slide: true,
        visible: true,
    })
    set dofIntensity(value: number) {
        this._intensity = value;
    }
    get dofIntensity(): number {
        return this._intensity;
    }

    @type(CCFloat)
    @property({
        group: { id: 'DepthOfField', name: 'DepthOfField (PostProcessing)', style: 'section' },
        type: CCFloat,
        range: [0.01, 10, 0.01],
        slide: true,
        visible: true,
    })
    set dofBlurRadius(value: number) {
        this._blurRadius = value;
    }
    get dofBlurRadius(): number {
        return this._blurRadius;
    }

    @type(Vec3)
    @property({
        group: { id: 'DepthOfField', name: 'DepthOfField (PostProcessing)', style: 'section' },
        type: Vec3,
        visible: true,
    })
    set dofFocusPos(value: Vec3) {
        this._focusPos = value;
    }
    get dofFocusPos(): Vec3 {
        return this._focusPos;
    }

    // PipelinePassBuilder
    getConfigOrder(): number {
        return this.configOrder;
    }
    getRenderOrder(): number {
        return this.renderOrder;
    }
    configCamera(
        camera: Readonly<renderer.scene.Camera>,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & DofPassConfigs): void {
        cameraConfigs.enableDof = pplConfigs.supportDepthSample
            && this._enableDof
            && !!this._material;

        if (cameraConfigs.enableDof) {
            // Output scene depth, this is allowed but has performance impact
            cameraConfigs.enableStoreSceneDepth = true;
            ++cameraConfigs.remainingPasses;
        }
    }
    windowResize(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: Readonly<CameraConfigs & DofPassConfigs>,
        window: renderer.RenderWindow): void {
        if (cameraConfigs.enableDof && this._material && !this._usesDiskFilter(this._material)) {
            ensureDofTarget(ppl, window, cameraConfigs);
        }
    }
    setup(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & Readonly<DofPassConfigs>,
        camera: renderer.scene.Camera,
        context: PipelineContext,
        prevRenderPass?: rendering.BasicRenderPassBuilder): rendering.BasicRenderPassBuilder | undefined {
        if (!cameraConfigs.enableDof) {
            return prevRenderPass;
        }
        --cameraConfigs.remainingPasses;

        assert(!!this._material);
        if (cameraConfigs.remainingPasses === 0) {
            return this._addDepthOfFieldPasses(ppl, pplConfigs,
                cameraConfigs, this._material,
                camera, cameraConfigs.width, cameraConfigs.height,
                context.colorName,
                context.depthStencilName,
                cameraConfigs.colorName);
        } else {
            const prefix = cameraConfigs.enableShadingScale
                ? `ScaledRadiance`
                : `Radiance`;
            const outputRadianceName = getPingPongRenderTarget(
                context.colorName, prefix, cameraConfigs.offscreenId);
            const inputRadianceName = context.colorName;
            context.colorName = outputRadianceName;
            return this._addDepthOfFieldPasses(ppl, pplConfigs,
                cameraConfigs, this._material,
                camera, cameraConfigs.width, cameraConfigs.height,
                inputRadianceName,
                context.depthStencilName,
                outputRadianceName);
        }
    }
    private _usesDiskFilter(material: Material): boolean {
        return material.passes.length === 1 || (this._dofFilter === DofFilter.Disk && supportsFilterSelection(material));
    }
    private _addDepthOfFieldPasses(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & Readonly<DofPassConfigs>,
        dofMaterial: Material,
        camera: renderer.scene.Camera,
        width: number,
        height: number,
        inputRadiance: string,
        inputDepthStencil: string,
        outputRadianceName: string,
    ): rendering.BasicRenderPassBuilder {
        this._cocParams.set(this._minRange, this._maxRange, this._blurRadius, this._intensity);
        this._focusPosVec4.set(this._focusPos.x, this._focusPos.y, this._focusPos.z, 1);
        this._cocTexSize.set(1.0 / width, 1.0 / height, width, height);

        const technique = dofMaterial.effectAsset?.techniques[dofMaterial.technique];
        const hasGaussianPasses = technique?.passes[0]?.pass === gaussianHorizontalPass;
        const useDisk = this._usesDiskFilter(dofMaterial);
        if (hasGaussianPasses || useDisk) {
            // Both filters use distance along the camera's forward axis.
            this._focusPosVec4.transformMat4(camera.matView);
            this._cocTexSize.z = -this._focusPosVec4.z;
            this._cocTexSize.w = ppl.device.capabilities.clipSpaceMinZ;
        }
        if (useDisk) {
            const pass = ppl.addRenderPass(width, height, diskPass);
            const passIndex = dofMaterial.passes.length === 1 ? 0 : 2;
            this._drawFilterPass(pass, camera, dofMaterial, passIndex, inputRadiance, inputDepthStencil, outputRadianceName);
            return pass;
        }

        // DOF can be enabled or switched to Gaussian without a window resize.
        const tempRadiance = ensureDofTarget(ppl, camera.window!, cameraConfigs);

        if (hasGaussianPasses) {
            this._cocTexSize.y = 0;
            // Apply the authored intensity only after both filter directions have been evaluated.
            this._cocParams.w = 1;
            const horizontal = ppl.addRenderPass(width, height, gaussianHorizontalPass);
            this._drawFilterPass(horizontal, camera, dofMaterial, 0, inputRadiance, inputDepthStencil, tempRadiance);

            this._cocTexSize.x = 0;
            this._cocTexSize.y = 1.0 / height;
            this._cocParams.w = this._intensity;
            const vertical = ppl.addRenderPass(width, height, gaussianVerticalPass);
            this._drawFilterPass(vertical, camera, dofMaterial, 1, tempRadiance, inputDepthStencil, outputRadianceName);
            return vertical;
        }

        // Existing custom materials keep their original blur and composite pass bindings.
        const blurPass = ppl.addRenderPass(width, height, 'cc-dof-blur');
        blurPass.addRenderTarget(tempRadiance, LoadOp.CLEAR, StoreOp.STORE, this._clearColorTransparentBlack);
        blurPass.addTexture(inputRadiance, 'screenTex');
        blurPass.setVec4('blurParams', this._cocParams);
        blurPass.setVec4('mainTexTexelSize', this._cocTexSize);
        blurPass
            .addQueue(rendering.QueueHint.OPAQUE)
            .addCameraQuad(camera, dofMaterial, 0); // addCameraQuad will set camera related UBOs
        // coc pass
        const cocPass = ppl.addRenderPass(width, height, 'cc-dof-coc');
        cocPass.addRenderTarget(outputRadianceName, LoadOp.CLEAR, StoreOp.STORE, this._clearColorTransparentBlack);
        cocPass.addTexture(tempRadiance, 'colorTex');
        cocPass.addTexture(inputDepthStencil, "DepthTex");
        cocPass.addTexture(inputRadiance, "screenTex");
        cocPass.setMat4('proj', camera.matProj);
        cocPass.setMat4('invProj', camera.matProjInv);
        cocPass.setMat4('viewMatInv', camera.node.worldMatrix);
        cocPass.setVec4('cocParams', this._cocParams);
        cocPass.setVec4('focus', this._focusPosVec4);
        cocPass
            .addQueue(rendering.QueueHint.OPAQUE)
            .addCameraQuad(camera, dofMaterial, 1);

        return cocPass;
    }

    private _drawFilterPass(
        pass: rendering.BasicRenderPassBuilder,
        camera: renderer.scene.Camera,
        material: Material,
        passIndex: number,
        inputColor: string,
        inputDepth: string,
        outputColor: string,
    ): void {
        pass.addRenderTarget(outputColor, LoadOp.CLEAR, StoreOp.STORE, this._clearColorTransparentBlack);
        pass.addTexture(inputColor, 'screenTex');
        pass.addTexture(inputDepth, 'DepthTex');
        pass.setMat4('dofInvProj', camera.matProjInv);
        pass.setVec4('dofSampling', this._cocTexSize);
        pass.setVec4('dofParams', this._cocParams);
        pass.addQueue(rendering.QueueHint.OPAQUE).addCameraQuad(camera, material, passIndex);
    }

    // Runtime members
    private readonly _clearColorTransparentBlack = new Color(0, 0, 0, 0);
    private readonly _cocParams = new Vec4(0, 0, 0, 0);
    private readonly _focusPosVec4 = new Vec4(0, 0, 0, 1);
    private readonly _cocTexSize = new Vec4(0, 0, 0, 0);
}
