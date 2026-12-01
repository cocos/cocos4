/* eslint-disable @typescript-eslint/ban-ts-comment */

import { isPointsLight } from '../shadow/dual-paraboloid';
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

import { BufferInfo, Buffer, BufferUsageBit, ClearFlagBit, Color, DescriptorSet, LoadOp,
    Format, Rect, Sampler, StoreOp, Texture, Viewport, MemoryUsageBit,
    UniformBlock,
} from '../../gfx';
import { ReflectionProbe } from '../../render-scene/scene/reflection-probe';
import { Camera, SkyBoxFlagValue } from '../../render-scene/scene/camera';
import { CSMLevel, ShadowType, Shadows } from '../../render-scene/scene/shadows';
import { Light, LightType } from '../../render-scene/scene/light';
import { DirectionalLight } from '../../render-scene/scene/directional-light';
import { RangedDirectionalLight } from '../../render-scene/scene/ranged-directional-light';
import { PointLight } from '../../render-scene/scene/point-light';
import { SphereLight } from '../../render-scene/scene/sphere-light';
import { SpotLight } from '../../render-scene/scene/spot-light';
import { UBOForwardLightEnum, supportsR32FloatTexture, supportsRGBA16HalfFloatTexture } from '../define';
import { BasicPipeline } from './pipeline';
import {
    AttachmentType, LightInfo,
    QueueHint, ResourceResidency, SceneFlags, UpdateFrequency,
} from './types';
import { Vec4, geometry, toRadian, cclegacy, RecyclePool } from '../../core';
import { RenderWindow } from '../../render-scene/core/render-window';
import { RasterPass, RenderData, RenderGraph } from './render-graph';
import { WebPipeline } from './web-pipeline';
import { DescriptorSetData, LayoutGraphData } from './layout-graph';
import { AABB } from '../../core/geometry';
import { getUBOTypeCount } from './utils';
import { init } from '.';

const _rangedDirLightBoundingBox = new AABB(0.0, 0.0, 0.0, 0.5, 0.5, 0.5);
const _tmpBoundingBox = new AABB();

// Anti-aliasing type, other types will be gradually added in the future
export enum AntiAliasing {
    NONE,
    FXAA,
    FXAAHQ,
}

export function getRTFormatBeforeToneMapping (ppl: BasicPipeline): Format {
    const useFloatOutput = ppl.getMacroBool('CC_USE_FLOAT_OUTPUT');
    return ppl.pipelineSceneData.isHDR && useFloatOutput && supportsRGBA16HalfFloatTexture(ppl.device) ? Format.RGBA16F : Format.RGBA8;
}

export function validPunctualLightsCulling (pipeline: BasicPipeline, camera: Camera): void {
    const sceneData = pipeline.pipelineSceneData;
    const validPunctualLights = sceneData.validPunctualLights;
    validPunctualLights.length = 0;
    const _sphere = geometry.Sphere.create(0, 0, 0, 1);
    const { spotLights } = camera.scene!;
    const disableLightmap = camera.node.scene.globals.disableLightmap;
    for (let i = 0; i < spotLights.length; i++) {
        const light = spotLights[i];
        if (light.baked && !disableLightmap) {
            continue;
        }

        geometry.Sphere.set(_sphere, light.position.x, light.position.y, light.position.z, light.range);
        if (geometry.intersect.sphereFrustum(_sphere, camera.frustum)) {
            validPunctualLights.push(light);
        }
    }

    const { sphereLights } = camera.scene!;
    for (let i = 0; i < sphereLights.length; i++) {
        const light = sphereLights[i];
        if (light.baked && !disableLightmap) {
            continue;
        }
        geometry.Sphere.set(_sphere, light.position.x, light.position.y, light.position.z, light.range);
        if (geometry.intersect.sphereFrustum(_sphere, camera.frustum)) {
            validPunctualLights.push(light);
        }
    }

    const { pointLights } = camera.scene!;
    for (let i = 0; i < pointLights.length; i++) {
        const light = pointLights[i];
        if (light.baked) {
            continue;
        }
        geometry.Sphere.set(_sphere, light.position.x, light.position.y, light.position.z, light.range);
        if (geometry.intersect.sphereFrustum(_sphere, camera.frustum)) {
            validPunctualLights.push(light);
        }
    }

    const { rangedDirLights } = camera.scene!;
    for (let i = 0; i < rangedDirLights.length; i++) {
        const light = rangedDirLights[i];
        AABB.transform(_tmpBoundingBox, _rangedDirLightBoundingBox, light.node!.getWorldMatrix());
        if (geometry.intersect.aabbFrustum(_tmpBoundingBox, camera.frustum)) {
            validPunctualLights.push(light);
        }
    }
    // in jsb, std::vector is not synchronized, so we need to assign it manually
    sceneData.validPunctualLights = validPunctualLights;
}

export function getCameraUniqueID (camera: Camera): number {
    return camera.cameraId;
}

export function getLoadOpOfClearFlag (clearFlag: ClearFlagBit, attachment: AttachmentType): LoadOp {
    let loadOp = LoadOp.CLEAR;
    if (!(clearFlag & ClearFlagBit.COLOR)
        && attachment === AttachmentType.RENDER_TARGET) {
        if (clearFlag & SkyBoxFlagValue.VALUE) {
            loadOp = LoadOp.CLEAR;
        } else {
            loadOp = LoadOp.LOAD;
        }
    }
    if ((clearFlag & ClearFlagBit.DEPTH_STENCIL) !== ClearFlagBit.DEPTH_STENCIL
        && attachment === AttachmentType.DEPTH_STENCIL) {
        if (!(clearFlag & ClearFlagBit.DEPTH)) loadOp = LoadOp.LOAD;
        if (!(clearFlag & ClearFlagBit.STENCIL)) loadOp = LoadOp.LOAD;
    }
    return loadOp;
}

export function getRenderArea (
    camera: Camera,
    width: number,
    height: number,
    light: Light | null = null,
    level = 0,
    out: Rect | undefined = undefined,
): Rect {
    out = out || new Rect();
    const vp = camera ? camera.viewport : new Rect(0, 0, 1, 1);
    const w = width;
    const h = height;
    out.x = vp.x * w;
    out.y = vp.y * h;
    out.width = vp.width * w;
    out.height = vp.height * h;
    if (light) {
        switch (light.type) {
        case LightType.DIRECTIONAL: {
            const mainLight = light as DirectionalLight;
            if (mainLight.shadowFixedArea || mainLight.csmLevel === CSMLevel.LEVEL_1) {
                out.x = 0;
                out.y = 0;
                out.width = w;
                out.height = h;
            } else {
                const screenSpaceSignY = cclegacy.director.root.device.capabilities.screenSpaceSignY;
                out.x = level % 2 * 0.5 * w;
                if (screenSpaceSignY > 0) {
                    out.y = (1 - Math.floor(level / 2)) * 0.5 * h;
                } else {
                    out.y = Math.floor(level / 2) * 0.5 * h;
                }
                out.width = 0.5 * w;
                out.height = 0.5 * h;
            }
            break;
        }
        case LightType.SPHERE:
        case LightType.POINT: {
            out.x = level * w * 0.5;
            out.y = 0;
            out.width = w * 0.5;
            out.height = h;
            break;
        }
        case LightType.SPOT: {
            out.x = 0;
            out.y = 0;
            out.width = w;
            out.height = h;
            break;
        }
        default:
        }
    }
    return out;
}

let shadowPass;
export function buildShadowPass (
    passName: Readonly<string>,
    ppl: BasicPipeline,
    camera: Camera,
    light: Light,
    level: number,
    width: Readonly<number>,
    height: Readonly<number>,
): void {
    const fboW = width;
    const fboH = height;
    const area = getRenderArea(camera, width, height, light, level);
    width = area.width;
    height = area.height;
    const device = ppl.device;
    const shadowMapName = passName;
    if (!ppl.containsResource(shadowMapName)) {
        const format = supportsR32FloatTexture(device) ? Format.R32F : Format.RGBA8;
        ppl.addRenderTarget(shadowMapName, format, fboW, fboH, ResourceResidency.MANAGED);
        ppl.addDepthStencil(`${shadowMapName}Depth`, Format.DEPTH_STENCIL, fboW, fboH, ResourceResidency.MANAGED);
    }
    ppl.updateRenderTarget(shadowMapName, fboW, fboH);
    ppl.updateDepthStencil(`${shadowMapName}Depth`, fboW, fboH);
    if (!level) {
        shadowPass = ppl.addRenderPass(fboW, fboH, 'default');
        shadowPass.name = passName;
        shadowPass.setViewport(new Viewport(0, 0, fboW, fboH));
        shadowPass.addRenderTarget(shadowMapName, LoadOp.CLEAR, StoreOp.STORE, new Color(1, 1, 1, camera.clearColor.w));
        shadowPass.addDepthStencil(
            `${shadowMapName}Depth`,
            LoadOp.CLEAR,
            StoreOp.DISCARD,
            camera.clearDepth,
            camera.clearStencil,
            ClearFlagBit.DEPTH_STENCIL,
        );
    }
    const queue = shadowPass.addQueue(QueueHint.RENDER_OPAQUE, 'shadow-caster');
    queue.addScene(
        camera,
        SceneFlags.SHADOW_CASTER | SceneFlags.OPAQUE_OBJECT | SceneFlags.MASK,
    ).useLightFrustum(light, light.type === LightType.SPOT ? 0 : level);
    queue.setViewport(new Viewport(area.x, area.y, area.width, area.height));
}

export function buildReflectionProbePass (
    camera: Camera,
    ppl: BasicPipeline,
    probe: ReflectionProbe,
    renderWindow: RenderWindow,
    faceIdx: number,
): void {
    const cameraName = `Camera${faceIdx}`;
    const area = probe.renderArea();
    const width = area.x;
    const height = area.y;
    const probeCamera = probe.camera;

    const probePassRTName = `reflectionProbePassColor${cameraName}`;
    const probePassDSName = `reflectionProbePassDS${cameraName}`;

    if (!ppl.containsResource(probePassRTName)) {
        ppl.addRenderWindow(probePassRTName, Format.RGBA8, width, height, renderWindow);
        ppl.addDepthStencil(probePassDSName, Format.DEPTH_STENCIL, width, height, ResourceResidency.EXTERNAL);
    }
    ppl.updateRenderWindow(probePassRTName, renderWindow);
    ppl.updateDepthStencil(probePassDSName, width, height);

    const probePass = ppl.addRenderPass(width, height, 'default');
    probePass.name = `ReflectionProbePass${faceIdx}`;
    probePass.setViewport(new Viewport(0, 0, width, height));
    probePass.addRenderTarget(
        probePassRTName,
        getLoadOpOfClearFlag(probeCamera.clearFlag, AttachmentType.RENDER_TARGET),
        StoreOp.STORE,
        new Color(probeCamera.clearColor.x, probeCamera.clearColor.y, probeCamera.clearColor.z, probeCamera.clearColor.w),
    );
    probePass.addDepthStencil(
        probePassDSName,
        getLoadOpOfClearFlag(probeCamera.clearFlag, AttachmentType.DEPTH_STENCIL),
        StoreOp.STORE,
        probeCamera.clearDepth,
        probeCamera.clearStencil,
        probeCamera.clearFlag,
    );
    const passBuilder = probePass.addQueue(QueueHint.RENDER_OPAQUE, 'reflect-map');
    const lightInfo = new LightInfo();
    lightInfo.probe = probe;
    passBuilder.addSceneOfCamera(camera, lightInfo, SceneFlags.REFLECTION_PROBE | SceneFlags.OPAQUE_OBJECT);
    updateCameraUBO(passBuilder as unknown as any, probeCamera, ppl);
}

export class ShadowInfo {
    shadowEnabled = false;
    mainLightShadowNames: string[] = [];
    spotLightShadowNames: string[] = [];
    validLights: Light[] = [];
    reset (): void {
        this.shadowEnabled = false;
        this.mainLightShadowNames.length = 0;
        this.spotLightShadowNames.length = 0;
        this.validLights.length = 0;
    }
}

export function buildShadowPasses (cameraName: string, camera: Camera, ppl: BasicPipeline): ShadowInfo {
    validPunctualLightsCulling(ppl, camera);
    const pipeline = ppl;
    const shadow = pipeline.pipelineSceneData.shadows;
    const validPunctualLights = ppl.pipelineSceneData.validPunctualLights;
    shadowInfo.reset();
    const shadows = ppl.pipelineSceneData.shadows;
    if (!shadow.enabled || shadow.type !== ShadowType.ShadowMap) { return shadowInfo; }
    shadowInfo.shadowEnabled = true;
    for (const light of validPunctualLights) {
        if (isPointsLight(light)) light.shadowMapEnabled = false;
    }
    const pointShadowFits = shadows.size.x * 2 <= ppl.device.capabilities.maxTextureSize;
    let n = 0;
    let m = 0;
    for (;n < shadow.maxReceived && m < validPunctualLights.length;) {
        const light = validPunctualLights[m];
        if (light.type === LightType.SPOT) {
            const spotLight = light as SpotLight;
            if (spotLight.shadowEnabled) {
                shadowInfo.validLights.push(light);
                n++;
            }
        }
        if (pointShadowFits && isPointsLight(light) && light.shadowEnabled && light.range > 0.0001) {
            light.shadowMapEnabled = true;
            shadowInfo.validLights.push(light);
            n++;
        }
        m++;
    }

    const { mainLight } = camera.scene!;
    // build shadow map
    const mapWidth = shadows.size.x;
    const mapHeight = shadows.size.y;
    if (mainLight && mainLight.shadowEnabled) {
        shadowInfo.mainLightShadowNames[0] = `MainLightShadow${cameraName}`;
        if (mainLight.shadowFixedArea) {
            buildShadowPass(
                shadowInfo.mainLightShadowNames[0],
                ppl,
                camera,
                mainLight,
                0,
                mapWidth,
                mapHeight,
            );
        } else {
            const csmLevel = pipeline.pipelineSceneData.csmSupported ? mainLight.csmLevel : 1;
            shadowInfo.mainLightShadowNames[0] = `MainLightShadow${cameraName}`;
            for (let i = 0; i < csmLevel; i++) {
                buildShadowPass(
                    shadowInfo.mainLightShadowNames[0],
                    ppl,
                    camera,
                    mainLight,
                    i,
                    mapWidth,
                    mapHeight,
                );
            }
        }
    }

    for (let l = 0; l < shadowInfo.validLights.length; l++) {
        const light = shadowInfo.validLights[l];
        const passName = `SpotLightShadow${l.toString()}${cameraName}`;
        shadowInfo.spotLightShadowNames[l] = passName;
        const width = isPointsLight(light) ? mapWidth * 2 : mapWidth;
        buildShadowPass(passName, ppl, camera, light, 0, width, mapHeight);
        if (isPointsLight(light)) buildShadowPass(passName, ppl, camera, light, 1, width, mapHeight);
    }
    return shadowInfo;
}
const shadowInfo = new ShadowInfo();

export function updateCameraUBO (setter: any, camera: Readonly<Camera>, ppl: Readonly<BasicPipeline>): void {
    const pipeline = cclegacy.director.root!.pipeline as WebPipeline;
    const sceneData = ppl.pipelineSceneData;
    const skybox = sceneData.skybox;
    // setter.addConstant('CCCamera');
    setter.setMat4('cc_matView', camera.matView);
    setter.setMat4('cc_matViewInv', camera.node.worldMatrix);
    setter.setMat4('cc_matProj', camera.matProj);
    setter.setMat4('cc_matProjInv', camera.matProjInv);
    setter.setMat4('cc_matViewProj', camera.matViewProj);
    setter.setMat4('cc_matViewProjInv', camera.matViewProjInv);
    setter.setVec4('cc_cameraPos', new Vec4(camera.position.x, camera.position.y, camera.position.z, pipeline.getCombineSignY()));
    // eslint-disable-next-line max-len
    setter.setVec4('cc_surfaceTransform', new Vec4(camera.surfaceTransform, 0.0, Math.cos(toRadian(skybox.getRotationAngle())), Math.sin(toRadian(skybox.getRotationAngle()))));
    // eslint-disable-next-line max-len
    setter.setVec4('cc_screenScale', new Vec4(sceneData.shadingScale, sceneData.shadingScale, 1.0 / sceneData.shadingScale, 1.0 / sceneData.shadingScale));
    setter.setVec4('cc_exposure', new Vec4(camera.exposure, 1.0 / camera.exposure, sceneData.isHDR ? 1.0 : 0.0, 1.0 / Camera.standardExposureValue));
}

function bindDescValue (desc: DescriptorSet, binding: number, value): void {
    if (value instanceof Buffer) {
        desc.bindBuffer(binding, value);
    } else if (value instanceof Texture) {
        desc.bindTexture(binding, value);
    } else if (value instanceof Sampler) {
        desc.bindSampler(binding, value);
    }
}

function bindGlobalDesc (desc: DescriptorSet, binding: number, value): void {
    bindDescValue(desc, binding, value);
}

export function getDescBinding (descId, descData: DescriptorSetData): number {
    const layoutData = descData;
    // find descriptor binding
    for (const block of layoutData.descriptorSetLayoutData.descriptorBlocks) {
        for (let i = 0; i !== block.descriptors.length; ++i) {
            if (descId === block.descriptors[i].descriptorID) {
                return block.offset + i;
            }
        }
    }
    return -1;
}

export function getDescBindingFromName (bindingName: string): number {
    const pipeline = cclegacy.director.root.pipeline as WebPipeline;
    const layoutGraph = pipeline.layoutGraph;
    const vertIds = layoutGraph.v();
    const descId = layoutGraph.attributeIndex.get(bindingName);
    let currDesData: DescriptorSetData;
    for (const i of vertIds) {
        const layout = layoutGraph.getLayout(i);
        const sets = layout.getSets();
        for (const [k, descData] of sets) {
            const layoutData = descData.descriptorSetLayoutData;
            const blocks = layoutData.descriptorBlocks;
            for (const b of blocks) {
                for (const ds of b.descriptors) {
                    if (ds.descriptorID === descId) {
                        currDesData = descData;
                        return getDescBinding(descId, currDesData);
                    }
                }
            }
        }
    }
    return -1;
}

const uploadedUniforms = new WeakMap<Buffer, Float32Array>();
function isUniformChanged (cached: Float32Array, values: number[]): boolean {
    return cached.length !== values.length || values.some((v, i) => !Object.is(Math.fround(v), cached[i]));
}

class DescBuffManager {
    private buffers: Buffer[] = [];
    private currBuffIdx: number = 0;
    private currUniform: Float32Array;
    private lastUploadedBuffer: Buffer | null = null;
    constructor (bufferSize: number, numBuffers: number = 2) {
        const root = cclegacy.director.root;
        const device = (root.pipeline as WebPipeline)?.device || root.device;
        const { buffers } = this;
        const bufferInfo = new BufferInfo(
            BufferUsageBit.UNIFORM | BufferUsageBit.TRANSFER_DST,
            MemoryUsageBit.HOST | MemoryUsageBit.DEVICE,
            bufferSize,
            bufferSize,
        );
        this.currUniform = new Float32Array(bufferSize / 4);
        for (let i = 0; i < numBuffers; i++) {
            buffers.push(device.createBuffer(bufferInfo));
        }
    }
    updateBuffer (binding: number, descriptorSet: DescriptorSet, values: number[]): void {
        const { buffers, currUniform } = this;
        let lastBuf = this.lastUploadedBuffer;
        if (!lastBuf || isUniformChanged(currUniform, values)) {
            if (lastBuf) {
                uploadedUniforms.delete(lastBuf);
            }
            lastBuf = buffers[this.currBuffIdx];
            this.currBuffIdx = (this.currBuffIdx + 1) % buffers.length;
            currUniform.set(values);
            lastBuf.update(currUniform);
            uploadedUniforms.set(lastBuf, currUniform);
            this.lastUploadedBuffer = lastBuf;
        }
        descriptorSet.bindBuffer(binding, lastBuf);
    }
    destroy (): void {
        const { buffers } = this;
        for (const buffer of buffers) {
            uploadedUniforms.delete(buffer);
            buffer.destroy();
        }
        buffers.length = 0;
        this.lastUploadedBuffer = null;
    }
}

interface ConstantBlockInfo {
    offset: number;
    buffer: number[];
    blockId: number;
}

interface LayoutUBOCache {
    descriptorSetData: DescriptorSetData;
    uniformBlockMap: Map<number, number[]>;
    constantBlockMap: Map<number, ConstantBlockInfo>;
}

const pipelineCaches = new WeakMap<WebPipeline, { buffsMap: Map<string, DescBuffManager>; layouts: Map<string, LayoutUBOCache> }>();
const pendingBlocks: Map<number, number[]> = new Map();

function getUBOCache (webPip: WebPipeline): { buffsMap: Map<string, DescBuffManager>; layouts: Map<string, LayoutUBOCache> } {
    let cache = pipelineCaches.get(webPip);
    if (!cache) {
        cache = { buffsMap: new Map(), layouts: new Map() };
        pipelineCaches.set(webPip, cache);
    }
    return cache;
}

export function destroyUBOCache (webPip: WebPipeline): void {
    const cache = pipelineCaches.get(webPip);
    if (!cache) { return; }
    for (const manager of cache.buffsMap.values()) {
        manager.destroy();
    }
    pipelineCaches.delete(webPip);
}

function getLayoutUBOCache (layoutName: string): LayoutUBOCache | undefined {
    const webPip = cclegacy.director.root.pipeline as WebPipeline;
    const { layouts } = getUBOCache(webPip);
    const descLayout = layouts.get(layoutName);
    if (descLayout) {
        return descLayout;
    }
    const lg = webPip.layoutGraph;
    const stageId = lg.locateChild(lg.N, layoutName);
    const layoutData = lg.getLayout(stageId).getSet(UpdateFrequency.PER_PASS);
    if (!layoutData) { return undefined; }
    const cache: LayoutUBOCache = { descriptorSetData: layoutData, uniformBlockMap: new Map(), constantBlockMap: new Map() };
    layouts.set(layoutName, cache);
    return cache;
}

export function getDescriptorSetDataFromLayout (layoutName: string): DescriptorSetData | undefined {
    return getLayoutUBOCache(layoutName)?.descriptorSetData;
}

export function getDescriptorSetDataFromLayoutId (id: number): DescriptorSetData | undefined {
    const webPip = cclegacy.director.root.pipeline as WebPipeline;
    const layout = webPip.layoutGraph.getLayout(id);
    const layoutData = layout.getSet(UpdateFrequency.PER_PASS);
    return layoutData;
}

function getUniformOffset (uniform: string, uniformBlock: UniformBlock): number {
    let offset = 0;
    for (const currUniform of uniformBlock.members) {
        if (currUniform.name === uniform) {
            return offset;
        }
        offset += getUBOTypeCount(currUniform.type) * currUniform.count;
    }
    return -1;
}

function addConstantBuffer (blockId: number, currBlock: UniformBlock, uniformBlockMap: Map<number, number[]>): number[] {
    let buffers = uniformBlockMap.get(blockId);
    if (buffers) {
        return buffers;
    }
    let currCount = 0;
    for (const uniform of currBlock.members) {
        currCount += getUBOTypeCount(uniform.type) * uniform.count;
    }
    buffers = new Array<number>(currCount).fill(0);
    uniformBlockMap.set(blockId, buffers);
    return buffers;
}

function updateConstantBlock ({ buffer, blockId, offset }: ConstantBlockInfo, data: number[]): void {
    const length = Math.min(data.length, buffer.length - offset);
    for (let i = 0; i < length; ++i) {
        buffer[offset + i] = data[i];
    }
    pendingBlocks.set(blockId, buffer);
}

export function updateGlobalDescBinding (user: RenderData, sceneId: number, layout = 'default'): void {
    const { constants, samplers, textures, buffers } = user;
    if (!constants.size && !textures.size && !samplers.size && !buffers.size) {
        return;
    }
    const webPip = cclegacy.director.root.pipeline as WebPipeline;
    const { buffsMap } = getUBOCache(webPip);
    const lg = webPip.layoutGraph;
    const { descriptorSetData, uniformBlockMap, constantBlockMap } = getLayoutUBOCache(layout)!;
    const descriptorSet = descriptorSetData.descriptorSet!;
    const uniformBlocks = descriptorSetData.descriptorSetLayoutData.uniformBlocks;
    if (pendingBlocks.size) {
        pendingBlocks.clear();
    }
    if (constants.size) {
        for (const [key, data] of constants) {
            let constantBlock = constantBlockMap.get(key);
            if (!constantBlock) {
                const currMemKey = Array.from(lg.constantIndex).find(([_, v]) => v === key)![0];
                for (const [blockId, uniformBlock] of uniformBlocks) {
                    const constantBuff = addConstantBuffer(blockId, uniformBlock, uniformBlockMap);
                    const offset = getUniformOffset(currMemKey, uniformBlock);
                    // not found
                    if (offset === -1) {
                        // Although the current uniformMem does not belong to the current uniform block,
                        // it does not mean that it should not be bound to the corresponding descriptor.
                        const binding = getDescBinding(blockId, descriptorSetData);
                        if (binding !== -1 && !descriptorSet.getBuffer(binding)) {
                            pendingBlocks.set(blockId, constantBuff);
                        }
                        continue;
                    }
                    constantBlock = { buffer: constantBuff, blockId, offset };
                    constantBlockMap.set(key, constantBlock);
                    updateConstantBlock(constantBlock, data);
                }
            } else {
                updateConstantBlock(constantBlock, data);
            }
        }
    }

    if (textures.size) {
        for (const [key, value] of textures) {
            const bindId = getDescBinding(key, descriptorSetData);
            if (bindId === -1) { continue; }
            const tex = descriptorSet.getTexture(bindId);
            if (value !== tex
            // @ts-ignore
            || (!tex.gpuTexture && !(tex.gpuTextureView && tex.gpuTextureView.gpuTexture))) {
                bindGlobalDesc(descriptorSet, bindId, value);
            }
        }
    }
    if (samplers.size) {
        for (const [key, value] of samplers) {
            const bindId = getDescBinding(key, descriptorSetData);
            if (bindId === -1) { continue; }
            const sampler = descriptorSet.getSampler(bindId);
            if (sampler !== value) {
                bindGlobalDesc(descriptorSet, bindId, value);
            }
        }
    }
    if (pendingBlocks.size) {
        for (const [blockId, values] of pendingBlocks) {
            const binding = getDescBinding(blockId, descriptorSetData);
            if (binding === -1) { continue; }
            const boundBuffer = descriptorSet.getBuffer(binding);
            const boundValues = boundBuffer ? uploadedUniforms.get(boundBuffer) : undefined;
            if (boundValues && !isUniformChanged(boundValues, values)) {
                continue;
            }
            const key = `${layout}:${blockId}:${sceneId}`;
            let manager = buffsMap.get(key);
            if (!manager) {
                manager = new DescBuffManager(values.length * 4);
                buffsMap.set(key, manager);
            }
            manager.updateBuffer(binding, descriptorSet, values);
        }
    }
    if (buffers.size) {
        for (const [key, value] of buffers) {
            const bindId = getDescBinding(key, descriptorSetData);
            if (bindId === -1) { continue; }
            const buffer = descriptorSet.getBuffer(bindId);
            if (buffer !== value) {
                bindGlobalDesc(descriptorSet, bindId, value);
            }
        }
    }
}

export function hashCombineKey (val): string {
    return `${val}-`;
}

export function hashCombineStr (str: string): number {
    // DJB2 HASH
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;// Convert to 32bit integer
    }
    return hash;
}

export function bool (val): boolean {
    return !!val;
}

export function AlignUp (value: number, alignment: number): number {
    return (value + (alignment - 1)) & ~(alignment - 1);
}
const kLightMeterScale = Camera.standardLightMeterScale;
export function SetLightUBO (
    light: Light | null,
    bHDR: boolean,
    exposure: number,
    shadowInfo: Shadows | null,
    buffer: Float32Array,
    offset: number,
    elemSize: number,
): void {
    const vec4Array = new Float32Array(4);
    let size = 0.0;
    let range = 0.0;
    let luminanceHDR = 0.0;
    let luminanceLDR = 0.0;

    if (light && light.type === LightType.SPHERE) {
        const sphereLight = light as SphereLight;
        vec4Array[0] = sphereLight.position.x;
        vec4Array[1] = sphereLight.position.y;
        vec4Array[2] = sphereLight.position.z;
        vec4Array[3] = LightType.SPHERE;
        size = sphereLight.size;
        range = sphereLight.range;
        luminanceHDR = sphereLight.luminanceHDR;
        luminanceLDR = sphereLight.luminanceLDR;
    } else if (light && light.type === LightType.SPOT) {
        const spotLight = light as SpotLight;
        vec4Array[0] = spotLight.position.x;
        vec4Array[1] = spotLight.position.y;
        vec4Array[2] = spotLight.position.z;
        vec4Array[3] = LightType.SPOT;
        size = spotLight.size;
        range = spotLight.range;
        luminanceHDR = spotLight.luminanceHDR;
        luminanceLDR = spotLight.luminanceLDR;
    } else if (light && light.type === LightType.POINT) {
        const pointLight = light as PointLight;
        vec4Array[0] = pointLight.position.x;
        vec4Array[1] = pointLight.position.y;
        vec4Array[2] = pointLight.position.z;
        vec4Array[3] = LightType.POINT;
        size = 0.0;
        range = pointLight.range;
        luminanceHDR = pointLight.luminanceHDR;
        luminanceLDR = pointLight.luminanceLDR;
    } else if (light && light.type === LightType.RANGED_DIRECTIONAL) {
        const rangedDirLight = light as RangedDirectionalLight;
        vec4Array[0] = rangedDirLight.position.x;
        vec4Array[1] = rangedDirLight.position.y;
        vec4Array[2] = rangedDirLight.position.z;
        vec4Array[3] = LightType.RANGED_DIRECTIONAL;
        size = 0.0;
        range = 0.0;
        luminanceHDR = rangedDirLight.illuminanceHDR;
        luminanceLDR = rangedDirLight.illuminanceLDR;
    }

    let index = offset + UBOForwardLightEnum.LIGHT_POS_OFFSET;
    buffer.set(vec4Array, index);

    index = offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET;
    vec4Array.set([size, range, 0, 0]);
    buffer.set(vec4Array, index);

    index = offset + UBOForwardLightEnum.LIGHT_COLOR_OFFSET;
    const color = light ? light.color : new Color();
    if (light && light.useColorTemperature) {
        const tempRGB = light.colorTemperatureRGB;
        buffer[index++] = color.x * tempRGB.x;
        buffer[index++] = color.y * tempRGB.y;
        buffer[index++] = color.z * tempRGB.z;
    } else {
        buffer[index++] = color.x;
        buffer[index++] = color.y;
        buffer[index++] = color.z;
    }

    if (bHDR) {
        buffer[index] = luminanceHDR * exposure * kLightMeterScale;
    } else {
        buffer[index] = luminanceLDR;
    }

    switch (light ? light.type : LightType.UNKNOWN) {
    case LightType.SPHERE:
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 0] = (light as SphereLight).artisticSoftEdge;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 1] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 2] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 3] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 2] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 3] = (shadowInfo?.enabled && shadowInfo.type === ShadowType.ShadowMap
            && (light as SphereLight | PointLight).shadowMapEnabled) ? 1 : 0;
        break;
    case LightType.SPOT: {
        const spotLight = light as SpotLight;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 2] = spotLight.spotAngle;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 3] =                (shadowInfo && shadowInfo.enabled
                 && spotLight.shadowEnabled
                 && shadowInfo.type === ShadowType.ShadowMap) ? 1.0 : 0.0;

        index = offset + UBOForwardLightEnum.LIGHT_DIR_OFFSET;
        const direction = spotLight.direction;
        buffer[index++] = direction.x;
        buffer[index++] = direction.y;
        buffer[index] = direction.z;

        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 0] = spotLight.artisticSoftEdge;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 1] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 2] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 3] = spotLight.angleAttenuationStrength;
    } break;
    case LightType.POINT:
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 0] = (light as PointLight).artisticSoftEdge;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 1] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 2] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 3] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 2] = 0;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 3] = (shadowInfo?.enabled && shadowInfo.type === ShadowType.ShadowMap
            && (light as SphereLight | PointLight).shadowMapEnabled) ? 1 : 0;
        break;
    case LightType.RANGED_DIRECTIONAL: {
        const rangedDirLight = light as RangedDirectionalLight;
        const right = rangedDirLight.right;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 0] = right.x;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 1] = right.y;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 2] = right.z;
        buffer[offset + UBOForwardLightEnum.LIGHT_SIZE_RANGE_ANGLE_OFFSET + 3] = 0;

        const direction = rangedDirLight.direction;
        buffer[offset + UBOForwardLightEnum.LIGHT_DIR_OFFSET + 0] = direction.x;
        buffer[offset + UBOForwardLightEnum.LIGHT_DIR_OFFSET + 1] = direction.y;
        buffer[offset + UBOForwardLightEnum.LIGHT_DIR_OFFSET + 2] = direction.z;
        buffer[offset + UBOForwardLightEnum.LIGHT_DIR_OFFSET + 3] = 0;

        const scale = rangedDirLight.scale;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 0] = scale.x * 0.5;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 1] = scale.y * 0.5;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 2] = scale.z * 0.5;
        buffer[offset + UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET + 3] = 0;
    } break;
    default:
        break;
    }
}

export function getSubpassOrPassID (sceneId: number, rg: RenderGraph, lg: LayoutGraphData): number {
    const queueId = rg.getParent(sceneId);
    const subpassOrPassID = rg.getParent(queueId);
    const passId = rg.getParent(subpassOrPassID);
    let layoutId = lg.N;
    // single render pass
    if (passId === rg.N) {
        const layoutName: string = rg.getLayout(subpassOrPassID);
        layoutId = lg.locateChild(lg.N, layoutName);
    } else {
        const passLayoutName: string = rg.getLayout(passId);
        const passLayoutId = lg.locateChild(lg.N, passLayoutName);

        const subpassLayoutName: string = rg.getLayout(subpassOrPassID);
        if (subpassLayoutName.length === 0) {
            layoutId = passLayoutId;
        } else {
            const subpassLayoutId = lg.locateChild(passLayoutId, subpassLayoutName);
            layoutId = subpassLayoutId;
        }
    }
    return layoutId;
}

export class RenderPassMergeInfo {
    constructor (
        public combineHash: number = 0,
        public needBeginRP: boolean = true,
        public needEndRP: boolean = true,
    ) {}
    init (
        combineHash: number,
        needBeginRP: boolean = true,
        needEndRP: boolean = true,
    ): void {
        this.combineHash = combineHash;
        this.needBeginRP = needBeginRP;
        this.needEndRP = needEndRP;
    }
}

const passOrders: RasterPass[] = [];
const rpCombineMap: Map<RasterPass, number> = new Map();
export const rpMergeInfos: Map<RasterPass, RenderPassMergeInfo> = new Map();
const rpMergeInfoPool = new RecyclePool<RenderPassMergeInfo>((): RenderPassMergeInfo => new RenderPassMergeInfo(), 16);
export function resetPassMGState (): void {
    rpMergeInfoPool.reset();
    if (rpMergeInfos.size) rpMergeInfos.clear();
    if (rpCombineMap.size) rpCombineMap.clear();
    passOrders.length = 0;
}
export function processPassMG (pass: RasterPass): void {
    const currCHash = rpCombineMap.get(pass)!;
    const currRPInfo = rpMergeInfoPool.add();
    if (!rpMergeInfos.has(pass)) {
        rpMergeInfos.set(pass, currRPInfo);
    }
    currRPInfo.init(currCHash);
    const poLen = passOrders.length;
    if (poLen !== 0) {
        let isLoadOP = false;
        for (const [_, raster] of pass.rasterViews) {
            if (raster.loadOp === LoadOp.LOAD) {
                isLoadOP = true;
                break;
            }
        }
        const prevPass = passOrders[poLen - 1];
        if (isLoadOP &&  rpCombineMap.get(prevPass) === currCHash) {
            const prevInfo = rpMergeInfos.get(prevPass)!;
            prevInfo.needEndRP = false;
            currRPInfo.needBeginRP = false;
        }
    }
    passOrders.push(pass);
}

export function genHashValue (pass: RasterPass): void {
    const hashCodeParts: string[] = [];
    const combineHashParts: string[] = [];
    for (const [name, raster] of pass.rasterViews) {
        const commonParts = [
            hashCombineKey(name),
            hashCombineKey(raster.slotName),
            hashCombineKey(raster.accessType),
            hashCombineKey(raster.attachmentType),
            hashCombineKey(raster.storeOp),
            hashCombineKey(raster.clearFlags),
            hashCombineKey(raster.slotID),
            hashCombineKey(raster.shaderStageFlags),
        ];

        const extraParts = [
            hashCombineKey(raster.loadOp),
            hashCombineKey(raster.clearColor.x),
            hashCombineKey(raster.clearColor.y),
            hashCombineKey(raster.clearColor.z),
            hashCombineKey(raster.clearColor.w),
        ];

        const fullHash = commonParts.concat(extraParts).join('');
        const combineHash = commonParts.join('');

        hashCodeParts.push(fullHash);
        combineHashParts.push(combineHash);
    }

    const subpassGraph = pass.subpassGraph;
    for (const v of subpassGraph.v()) {
        const resolvePairs = subpassGraph.getSubpass(v).resolvePairs;
        for (const resolve of resolvePairs) {
            const commonParts = [
                hashCombineKey(resolve.source),
                hashCombineKey(resolve.target),
            ];
            const combineHash = commonParts.join('');
            combineHashParts.push(combineHash);
        }
    }

    pass.hashValue = hashCombineStr(hashCodeParts.join(''));
    rpCombineMap.set(pass, hashCombineStr(combineHashParts.join('')));
    processPassMG(pass);
}
