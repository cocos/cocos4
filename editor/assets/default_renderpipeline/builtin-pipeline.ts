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
    assert, cclegacy, clamp, geometry, gfx, Layers, Material, pipeline,
    PipelineEventProcessor, PipelineEventType, ReflectionProbeManager, renderer,
    rendering, sys, Vec2, Vec3, Vec4, warn, macro,
} from 'cc';

import { DEBUG, EDITOR } from 'cc/env';

import {
    BloomType,
    makePipelineSettings,
    PipelineSettings,
    SSR,
    SSRQuality,
} from './builtin-pipeline-types';

const { AABB, Sphere, intersect } = geometry;
const { ClearFlagBit, Color, Format, FormatFeatureBit, LoadOp, StoreOp, TextureType, Viewport } = gfx;
const { scene } = renderer;
const { CameraUsage, CSMLevel, LightType } = scene;

function forwardNeedClearColor(camera: Readonly<renderer.scene.Camera>): boolean {
    return !!(camera.clearFlag & (ClearFlagBit.COLOR | (ClearFlagBit.STENCIL << 1)));
}

function getCsmMainLightViewport(
    light: renderer.scene.DirectionalLight,
    w: number,
    h: number,
    level: number,
    vp: gfx.Viewport,
    screenSpaceSignY: number,
): void {
    if (light.shadowFixedArea || light.csmLevel === CSMLevel.LEVEL_1) {
        vp.left = 0;
        vp.top = 0;
        vp.width = Math.trunc(w);
        vp.height = Math.trunc(h);
    } else {
        vp.left = Math.trunc(level % 2 * 0.5 * w);
        if (screenSpaceSignY > 0) {
            vp.top = Math.trunc((1 - Math.floor(level / 2)) * 0.5 * h);
        } else {
            vp.top = Math.trunc(Math.floor(level / 2) * 0.5 * h);
        }
        vp.width = Math.trunc(0.5 * w);
        vp.height = Math.trunc(0.5 * h);
    }
    vp.left = Math.max(0, vp.left);
    vp.top = Math.max(0, vp.top);
    vp.width = Math.max(1, vp.width);
    vp.height = Math.max(1, vp.height);
}

export class PipelineConfigs {
    device?: gfx.Device;
    isWeb = false;
    isWebGL1 = false;
    isWebGL2 = false;
    isWebGPU = false;
    isMobile = false;
    isHDR = false;
    useFloatOutput = false;
    toneMappingType = 0; // 0: ACES, 1: None
    shadowEnabled = false;
    shadowMapFormat = Format.R32F;
    shadowMapSize = new Vec2(1, 1);
    usePlanarShadow = false;
    screenSpaceSignY = 1;
    supportDepthSample = false;
    mobileMaxSpotLightShadowMaps = 1;

    platform = new Vec4(0, 0, 0, 0);
}

function setupPipelineConfigs(
    ppl: rendering.BasicPipeline,
    configs: PipelineConfigs,
): void {
    const sampleFeature = FormatFeatureBit.SAMPLED_TEXTURE | FormatFeatureBit.LINEAR_FILTER;
    const device = ppl.device;
    configs.device = device;
    // Platform
    configs.isWeb = !sys.isNative;
    configs.isWebGL1 = device.gfxAPI === gfx.API.WEBGL;
    configs.isWebGL2 = device.gfxAPI === gfx.API.WEBGL2;
    configs.isWebGPU = device.gfxAPI === gfx.API.WEBGPU;
    configs.isMobile = sys.isMobile;

    // Rendering
    configs.isHDR = ppl.pipelineSceneData.isHDR; // Has tone mapping
    configs.useFloatOutput = ppl.getMacroBool('CC_USE_FLOAT_OUTPUT');
    configs.toneMappingType = ppl.pipelineSceneData.postSettings.toneMappingType;
    // Shadow
    const shadowInfo = ppl.pipelineSceneData.shadows;
    configs.shadowEnabled = shadowInfo.enabled;
    configs.shadowMapFormat = pipeline.supportsR32FloatTexture(ppl.device) ? Format.R32F : Format.RGBA8;
    configs.shadowMapSize.set(shadowInfo.size);
    configs.usePlanarShadow = shadowInfo.enabled && shadowInfo.type === renderer.scene.ShadowType.Planar;
    // Device
    configs.screenSpaceSignY = ppl.device.capabilities.screenSpaceSignY;
    configs.supportDepthSample = (ppl.device.getFormatFeatures(Format.DEPTH_STENCIL) & sampleFeature) === sampleFeature;
    // Constants
    const screenSpaceSignY = device.capabilities.screenSpaceSignY;
    configs.platform.x = configs.isMobile ? 1.0 : 0.0;
    configs.platform.w = (screenSpaceSignY * 0.5 + 0.5) << 1 | (device.capabilities.clipSpaceSignY * 0.5 + 0.5);
}

export interface PipelineSettings2 extends PipelineSettings {
    _passes?: rendering.PipelinePassBuilder[];
}

const defaultSettings = makePipelineSettings();
const ssrStepCounts: Record<SSRQuality, number> = {
    [SSRQuality.Low]: 12,
    [SSRQuality.Medium]: 24,
    [SSRQuality.High]: 48,
};

// 每个槽位只缓存当前尺寸和格式的临时附件。替换槽位时，后处理描述符一并失效。
class CameraTargets {
    constructor(
        readonly pipeline: rendering.BasicPipeline,
        readonly width: number,
        readonly height: number,
        readonly format: gfx.Format,
    ) {}
    msaaSamples = 0;
    ssrMsaaSamples = 0;
    kawaseIterations = -1;
    mipmap?: { prefilter: RenderTextureDesc; down: RenderTextureDesc[]; up: RenderTextureDesc[] };
    dof = '';
    uiDepth = '';
}

export class CameraConfigs {
    settings: PipelineSettings = defaultSettings;
    // Window
    isMainGameWindow = false;
    renderWindowId = 0;
    // 同窗相机共享最终输出，缩放附件和依赖其尺寸的临时资源需要独立命名。
    renderTargetId: number | string = 0;
    targets!: CameraTargets;
    // Camera
    colorName = '';
    depthStencilName = '';
    // Pipeline
    enableFullPipeline = false;
    enableProfiler = false;
    remainingPasses = 0;
    // Shading Scale
    enableShadingScale = false;
    shadingScale = 1.0;
    // 相机显式开启缩放时，UI 随场景一起缩放；全局动态分辨率仍沿用原有的 UI 绘制路径。
    get scaleUIWithScene(): boolean {
        return this.enableShadingScale && this.settings.enableShadingScale;
    }
    // 默认 2D 材质直接输出显示颜色，不能再对其应用 HDR 色调映射和 LinearToSRGB。
    get drawUIAfterToneMapping(): boolean {
        return this.scaleUIWithScene && this.enableHDR;
    }
    nativeWidth = 1;
    nativeHeight = 1;
    width = 1; // Scaled width
    height = 1; // Scaled height
    readonly viewport = new Viewport();
    readonly renderViewport = new Viewport();
    // 自定义 Pass 在配置阶段就可能读取原生窗口视口，最终复制不能覆盖它。
    readonly uvRect = new Vec4(1.0, 1.0, 0.0, 0.0);
    readonly copyUVRect = new Vec4();
    readonly uvClamp = new Vec4();
    // Radiance
    enableHDR = false;
    enableSSR?: boolean;
    radianceFormat = gfx.Format.RGBA8;
    // Tone Mapping
    copyAndTonemapMaterial: Material | null = null;
    // Depth
    /** @en mutable */
    enableStoreSceneDepth = false;
}

const sClearColorTransparentBlack = new Color(0, 0, 0, 0);

function sortPipelinePassBuildersByConfigOrder(passBuilders: rendering.PipelinePassBuilder[]): void {
    passBuilders.sort((a, b) => {
        return a.getConfigOrder() - b.getConfigOrder();
    });
}

function sortPipelinePassBuildersByRenderOrder(passBuilders: rendering.PipelinePassBuilder[]): void {
    passBuilders.sort((a, b) => {
        return a.getRenderOrder() - b.getRenderOrder();
    });
}

export function addCopyToScreenPass(
    ppl: rendering.BasicPipeline,
    pplConfigs: Readonly<PipelineConfigs>,
    cameraConfigs: CameraConfigs,
    input: string,
    nativeInput = false,
): rendering.BasicRenderPassBuilder {
    assert(!!cameraConfigs.copyAndTonemapMaterial);
    // FSR 已输出原生尺寸。其他输入使用实际渲染尺寸，包括取整后的子视口。
    const src = nativeInput ? cameraConfigs.viewport : cameraConfigs.renderViewport;
    const w = nativeInput ? cameraConfigs.nativeWidth : cameraConfigs.width;
    const h = nativeInput ? cameraConfigs.nativeHeight : cameraConfigs.height;
    cameraConfigs.copyUVRect.set(src.width / w, src.height / h, src.left / w, src.top / h);
    const pass = ppl.addRenderPass(
        cameraConfigs.nativeWidth,
        cameraConfigs.nativeHeight,
        'cc-tone-mapping');
    pass.setViewport(cameraConfigs.viewport);
    pass.addRenderTarget(
        cameraConfigs.colorName,
        LoadOp.CLEAR, StoreOp.STORE,
        sClearColorTransparentBlack);
    pass.addTexture(input, 'inputTexture');
    pass.setVec4('uvRect', cameraConfigs.copyUVRect);
    // 保持材质 Pass 1 只需 uvRect 的旧约定。只有分屏复制使用限制采样范围的 Pass 2。
    const clampUV = src.left !== 0 || src.top !== 0 || src.width !== w || src.height !== h;
    if (clampUV) {
        cameraConfigs.uvClamp.set((src.left + 0.5) / w, (src.top + 0.5) / h,
            (src.left + src.width - 0.5) / w, (src.top + src.height - 0.5) / h);
        pass.setVec4('uvClamp', cameraConfigs.uvClamp);
    }
    pass.addQueue(rendering.QueueHint.OPAQUE)
        .addFullscreenQuad(cameraConfigs.copyAndTonemapMaterial, clampUV ? 2 : 1);
    return pass;
}

function setCameraViewport(out: gfx.Viewport, camera: renderer.scene.Camera, width: number, height: number): void {
    // Native 的 viewport 使用 width/height，不能读取 z/w。
    const viewport = camera.viewport;
    // 相邻视口共用同一条取整后的边界，避免奇数尺寸下重叠或越界。
    out.left = Math.min(Math.round(viewport.x * width), width - 1);
    out.top = Math.min(Math.round(viewport.y * height), height - 1);
    out.width = Math.max(Math.round((viewport.x + viewport.width) * width) - out.left, 1);
    out.height = Math.max(Math.round((viewport.y + viewport.height) * height) - out.top, 1);
}

export function isFullViewport(cameraConfigs: Readonly<CameraConfigs>): boolean {
    const viewport = cameraConfigs.viewport;
    return viewport.left === 0
        && viewport.top === 0
        && viewport.width >= cameraConfigs.nativeWidth
        && viewport.height >= cameraConfigs.nativeHeight;
}

export function getPingPongRenderTarget(prevName: string, prefix: string, id: number | string): string {
    if (prevName.startsWith(prefix)) {
        return `${prefix}${1 - Number(prevName.charAt(prefix.length))}_${id}`;
    } else {
        return `${prefix}0_${id}`;
    }
}

export interface PipelineContext {
    colorName: string;
    depthStencilName: string;
}

class ForwardLighting {
    // 对分屏缩放相机，在整张临时 RT 上执行 CLEAR，只在相机视口内绘制。
    // 否则 Bloom 等全图采样会读到此槽位上一次使用者在视口外留下的内容。
    drawViewport: gfx.Viewport | null = null;

    addQueue(pass: rendering.BasicRenderPassBuilder, hint: rendering.QueueHint, phase = 'default'): rendering.RenderQueueBuilder {
        const queue = pass.addQueue(hint, phase);
        if (this.drawViewport) queue.setViewport(this.drawViewport);
        return queue;
    }

    // Active lights
    private readonly lights: renderer.scene.Light[] = [];
    // Active spot lights with shadows (Mutually exclusive with `lights`)
    private readonly shadowEnabledSpotLights: renderer.scene.SpotLight[] = [];

    // Internal cached resources
    private readonly _sphere = Sphere.create(0, 0, 0, 1);
    private readonly _boundingBox = new AABB();
    private readonly _rangedDirLightBoundingBox = new AABB(0.0, 0.0, 0.0, 0.5, 0.5, 0.5);

    // ----------------------------------------------------------------
    // Interface
    // ----------------------------------------------------------------
    public cullLights(scene: renderer.RenderScene, frustum: geometry.Frustum, cameraPos?: Vec3): void {
        // TODO(zhouzhenglong): Make light culling native
        this.lights.length = 0;
        this.shadowEnabledSpotLights.length = 0;
        // spot lights
        for (const light of scene.spotLights) {
            if (light.baked) {
                continue;
            }
            Sphere.set(this._sphere, light.position.x, light.position.y, light.position.z, light.range);
            if (intersect.sphereFrustum(this._sphere, frustum)) {
                if (light.shadowEnabled) {
                    this.shadowEnabledSpotLights.push(light);
                } else {
                    this.lights.push(light);
                }
            }
        }
        // sphere lights
        for (const light of scene.sphereLights) {
            if (light.baked) {
                continue;
            }
            Sphere.set(this._sphere, light.position.x, light.position.y, light.position.z, light.range);
            if (intersect.sphereFrustum(this._sphere, frustum)) {
                this.lights.push(light);
            }
        }
        // point lights
        for (const light of scene.pointLights) {
            if (light.baked) {
                continue;
            }
            Sphere.set(this._sphere, light.position.x, light.position.y, light.position.z, light.range);
            if (intersect.sphereFrustum(this._sphere, frustum)) {
                this.lights.push(light);
            }
        }
        // ranged dir lights
        for (const light of scene.rangedDirLights) {
            AABB.transform(this._boundingBox, this._rangedDirLightBoundingBox, light.node!.getWorldMatrix());
            if (intersect.aabbFrustum(this._boundingBox, frustum)) {
                this.lights.push(light);
            }
        }

        if (cameraPos) {
            this.shadowEnabledSpotLights.sort(
                (lhs, rhs) => Vec3.squaredDistance(cameraPos, lhs.position) - Vec3.squaredDistance(cameraPos, rhs.position),
            );
        }
    }
    private _addLightQueues(camera: renderer.scene.Camera, pass: rendering.BasicRenderPassBuilder): void {
        for (const light of this.lights) {
            const queue = this.addQueue(pass, rendering.QueueHint.BLEND, 'forward-add');
            switch (light.type) {
                case LightType.SPHERE:
                    queue.name = 'sphere-light';
                    break;
                case LightType.SPOT:
                    queue.name = 'spot-light';
                    break;
                case LightType.POINT:
                    queue.name = 'point-light';
                    break;
                case LightType.RANGED_DIRECTIONAL:
                    queue.name = 'ranged-directional-light';
                    break;
                default:
                    queue.name = 'unknown-light';
            }
            queue.addScene(
                camera,
                rendering.SceneFlags.BLEND,
                light,
            );
        }
    }
    private _addSpotlightShadowPass(
        ppl: rendering.BasicPipeline,
        camera: renderer.scene.Camera,
        light: renderer.scene.SpotLight,
        index: number,
    ): void {
        const size = ppl.pipelineSceneData.shadows.size;
        const shadowPass = ppl.addRenderPass(size.x, size.y, 'default');
        shadowPass.name = `SpotLightShadowPass${index}`;
        shadowPass.addRenderTarget(`SpotShadowMap${index}`, LoadOp.CLEAR, StoreOp.STORE, new Color(1, 1, 1, 1));
        shadowPass.addDepthStencil(`SpotShadowDepth${index}`, LoadOp.CLEAR, StoreOp.DISCARD);
        shadowPass.addQueue(rendering.QueueHint.NONE, 'shadow-caster')
            .addScene(camera, rendering.SceneFlags.OPAQUE | rendering.SceneFlags.MASK | rendering.SceneFlags.SHADOW_CASTER)
            .useLightFrustum(light);
    }
    public addSpotlightShadowPasses(
        ppl: rendering.BasicPipeline,
        camera: renderer.scene.Camera,
        maxNumShadowMaps: number,
    ): void {
        let i = 0;
        for (const light of this.shadowEnabledSpotLights) {
            this._addSpotlightShadowPass(ppl, camera, light, i);
            ++i;
            if (i >= maxNumShadowMaps) {
                break;
            }
        }
    }
    public addLightQueues(pass: rendering.BasicRenderPassBuilder,
        camera: renderer.scene.Camera, maxNumShadowMaps: number): void {
        this._addLightQueues(camera, pass);
        let i = 0;
        for (const light of this.shadowEnabledSpotLights) {
            // Add spot-light pass
            // Save last RenderPass to the `pass` variable
            // TODO(zhouzhenglong): Fix per queue addTexture
            pass.addTexture(`SpotShadowMap${i}`, 'cc_spotShadowMap');
            const queue = this.addQueue(pass, rendering.QueueHint.BLEND, 'forward-add');
            queue.addScene(camera, rendering.SceneFlags.BLEND, light);
            ++i;
            if (i >= maxNumShadowMaps) {
                break;
            }
        }
    }

    public addRemainingSpotlights(
        ppl: rendering.BasicPipeline,
        camera: renderer.scene.Camera,
        pass: rendering.BasicMultisampleRenderPassBuilder,
        firstLight: number,
        samples: gfx.SampleCount,
        viewport: gfx.Viewport,
        colorName: string,
        depthStencilName: string,
    ): rendering.BasicMultisampleRenderPassBuilder {
        // Each pass can bind only one spot shadow map. Reuse its slot after
        // the preceding light has been accumulated, keeping the main shadow map intact.
        for (let i = firstLight; i < this.shadowEnabledSpotLights.length; ++i) {
            const light = this.shadowEnabledSpotLights[i];
            this._addSpotlightShadowPass(ppl, camera, light, 0);
            pass = ppl.addMultisampleRenderPass(viewport.width, viewport.height, samples, 0, 'default');
            pass.name = 'SpotlightWithShadowMap';
            pass.setViewport(viewport);
            pass.addRenderTarget(colorName, LoadOp.LOAD, StoreOp.STORE);
            pass.addDepthStencil(depthStencilName, LoadOp.LOAD, StoreOp.STORE);
            pass.addTexture('SpotShadowMap0', 'cc_spotShadowMap');
            this.addQueue(pass, rendering.QueueHint.BLEND, 'forward-add')
                .addScene(camera, rendering.SceneFlags.BLEND, light);
        }
        return pass;
    }

    // Notice: ForwardLighting cannot handle a lot of lights.
    // If there are too many lights, the performance will be very poor.
    // If many lights are needed, please implement a forward+ or deferred rendering pipeline.
    public addLightPasses(
        colorName: string,
        depthStencilName: string,
        depthStencilStoreOp: gfx.StoreOp,
        id: number, // window id
        width: number,
        height: number,
        camera: renderer.scene.Camera,
        viewport: gfx.Viewport,
        ppl: rendering.BasicPipeline,
        pass: rendering.BasicRenderPassBuilder,
    ): rendering.BasicRenderPassBuilder {
        this._addLightQueues(camera, pass);

        let count = 0;
        const shadowMapSize = ppl.pipelineSceneData.shadows.size;
        for (const light of this.shadowEnabledSpotLights) {
            const shadowPass = ppl.addRenderPass(shadowMapSize.x, shadowMapSize.y, 'default');
            shadowPass.name = 'SpotlightShadowPass';
            // Reuse csm shadow map
            shadowPass.addRenderTarget(`ShadowMap${id}`, LoadOp.CLEAR, StoreOp.STORE, new Color(1, 1, 1, 1));
            shadowPass.addDepthStencil(`ShadowDepth${id}`, LoadOp.CLEAR, StoreOp.DISCARD);
            shadowPass.addQueue(rendering.QueueHint.NONE, 'shadow-caster')
                .addScene(camera, rendering.SceneFlags.OPAQUE | rendering.SceneFlags.MASK | rendering.SceneFlags.SHADOW_CASTER)
                .useLightFrustum(light);

            // Add spot-light pass
            // Save last RenderPass to the `pass` variable
            ++count;
            const storeOp = count === this.shadowEnabledSpotLights.length
                ? depthStencilStoreOp
                : StoreOp.STORE;

            pass = ppl.addRenderPass(width, height, 'default');
            pass.name = 'SpotlightWithShadowMap';
            pass.setViewport(viewport);
            pass.addRenderTarget(colorName, LoadOp.LOAD);
            pass.addDepthStencil(depthStencilName, LoadOp.LOAD, storeOp);
            pass.addTexture(`ShadowMap${id}`, 'cc_spotShadowMap');
            const queue = this.addQueue(pass, rendering.QueueHint.BLEND, 'forward-add');
            queue.addScene(
                camera,
                rendering.SceneFlags.BLEND,
                light,
            );
        }
        return pass;
    }

    public isMultipleLightPassesNeeded(): boolean {
        return this.shadowEnabledSpotLights.length > 0;
    }
}

export interface ForwardPassConfigs {
    enableMainLightShadowMap: boolean;
    enableMainLightPlanarShadowMap: boolean;
    enablePlanarReflectionProbe: boolean;
    enableMSAA: boolean;
    enableSingleForwardPass: boolean;
}

export class BuiltinForwardPassBuilder implements rendering.PipelinePassBuilder {
    static ConfigOrder = 100;
    static RenderOrder = 100;
    getConfigOrder(): number {
        return BuiltinForwardPassBuilder.ConfigOrder;
    }
    getRenderOrder(): number {
        return BuiltinForwardPassBuilder.RenderOrder;
    }
    private _supportsSSRMSAA(configs: Readonly<PipelineConfigs>, format: gfx.Format, samples: gfx.SampleCount): boolean {
        const device = configs.device;
        if (!device) { return false; }
        if (configs.isWebGL2) {
            // The WebGL2 gfx backend inherits Device.getMaxSampleCount's X1
            // default. Query the renderbuffer formats once per device.
            if (device !== this._ssrSampleDevice) {
                this._ssrSampleDevice = device;
                this._ssrSampleCounts.clear();
            }
            const gl = (device as gfx.Device & { readonly gl: WebGL2RenderingContext }).gl;
            if (!gl?.getInternalformatParameter) { return false; }
            const supportedCount = (internalFormat: number): number => {
                let counts = this._ssrSampleCounts.get(internalFormat);
                if (!counts) {
                    const supported = gl.getInternalformatParameter(gl.RENDERBUFFER, internalFormat, gl.SAMPLES);
                    counts = Array.from(supported || [], Number).sort((a, b) => a - b);
                    this._ssrSampleCounts.set(internalFormat, counts);
                }
                // WebGL2 may round a requested count up to a supported count.
                return counts.find(count => count >= samples) || 0;
            };
            const color = supportedCount(format === Format.RGBA16F ? gl.RGBA16F : gl.RGBA8);
            return color > 1 && color === supportedCount(gl.DEPTH24_STENCIL8);
        }
        return device.hasFeature(gfx.Feature.MULTI_SAMPLE_RESOLVE_DEPTH_STENCIL);
    }
    configCamera(
        camera: Readonly<renderer.scene.Camera>,
        pipelineConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & ForwardPassConfigs): void {
        // Shadow
        cameraConfigs.enableMainLightShadowMap = pipelineConfigs.shadowEnabled
            && !pipelineConfigs.usePlanarShadow
            && !!camera.scene
            && !!camera.scene.mainLight
            && camera.scene.mainLight.shadowEnabled;

        cameraConfigs.enableMainLightPlanarShadowMap = pipelineConfigs.shadowEnabled
            && pipelineConfigs.usePlanarShadow
            && !!camera.scene
            && !!camera.scene.mainLight
            && camera.scene.mainLight.shadowEnabled;

        // Reflection Probe
        cameraConfigs.enablePlanarReflectionProbe = cameraConfigs.isMainGameWindow
            || camera.cameraUsage === CameraUsage.SCENE_VIEW
            || camera.cameraUsage === CameraUsage.GAME_VIEW
            || camera.cameraUsage === CameraUsage.PREVIEW;

        // SSR reads the opaque camera buffers. Keep the original path for stacked
        // or partial cameras whose color/depth belongs to another viewport.
        const ssr = cameraConfigs.settings.ssr;
        const ssrPass = ssr?.enabled && ssr.intensity > 0 ? rendering.getPassID('cc-ssr') : rendering.INVALID_ID;
        cameraConfigs.enableSSR = ssrPass !== rendering.INVALID_ID
            && pipelineConfigs.supportDepthSample
            && isFullViewport(cameraConfigs)
            && forwardNeedClearColor(camera) && !!(camera.clearFlag & ClearFlagBit.DEPTH)
            && rendering.getPhaseID(ssrPass, 'ssr-receiver') !== rendering.INVALID_ID;

        const msaa = cameraConfigs.settings.msaa;
        // WebGL1 uses single-sample targets, so enabling MSAA in the inspector must not disable SSR.
        const canUseMSAA = msaa.enabled && !pipelineConfigs.isWebGL1 && !cameraConfigs.enableStoreSceneDepth;
        if (cameraConfigs.enableSSR && canUseMSAA) {
            // Preserve normal MSAA on devices that cannot resolve opaque depth for SSR.
            cameraConfigs.enableSSR = this._supportsSSRMSAA(pipelineConfigs, cameraConfigs.radianceFormat, msaa.sampleCount);
        }
        // A WebGL2 canvas can supply implicit MSAA, but the SSR path resolves to an offscreen target.
        cameraConfigs.enableMSAA = canUseMSAA
            && (!pipelineConfigs.isWebGL2 || cameraConfigs.enableSSR || cameraConfigs.remainingPasses > 0
                || (!macro.ENABLE_WEBGL_ANTIALIAS && macro.ENABLE_TRANSPARENT_CANVAS));

        // Forward rendering (Depend on MSAA and TBR)
        cameraConfigs.enableSingleForwardPass
            = pipelineConfigs.isMobile || cameraConfigs.enableMSAA;

        ++cameraConfigs.remainingPasses;
    }
    setupShadowMaps(ppl: rendering.BasicPipeline, pplConfigs: Readonly<PipelineConfigs>, window: renderer.RenderWindow): void {
        const id = window.renderWindowId;
        // Mainlight ShadowMap
        ppl.addRenderTarget(
            `ShadowMap${id}`,
            pplConfigs.shadowMapFormat,
            pplConfigs.shadowMapSize.x,
            pplConfigs.shadowMapSize.y,
        );
        ppl.addDepthStencil(
            `ShadowDepth${id}`,
            Format.DEPTH_STENCIL,
            pplConfigs.shadowMapSize.x,
            pplConfigs.shadowMapSize.y,
        );

        // MSAA 可在窗口尺寸不变时启用，预注册单 Pass 可能引用的聚光灯阴影描述符。
        const { shadowMapSize, shadowMapFormat, mobileMaxSpotLightShadowMaps } = pplConfigs;
        for (let i = 0; i < mobileMaxSpotLightShadowMaps; ++i) {
            ppl.addRenderTarget(`SpotShadowMap${i}`, shadowMapFormat, shadowMapSize.x, shadowMapSize.y);
            ppl.addDepthStencil(`SpotShadowDepth${i}`, Format.DEPTH_STENCIL, shadowMapSize.x, shadowMapSize.y);
        }
    }
    setup(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & ForwardPassConfigs,
        camera: renderer.scene.Camera,
        context: PipelineContext): rendering.BasicRenderPassBuilder | undefined {
        // Add global constants
        ppl.setVec4('g_platform', pplConfigs.platform);

        const id = camera.window.renderWindowId;

        const scene = camera.scene!;
        const mainLight = scene.mainLight;

        --cameraConfigs.remainingPasses;
        assert(cameraConfigs.remainingPasses >= 0);

        // Forward Lighting (Light Culling)
        this.forwardLighting.cullLights(scene, camera.frustum);

        // Main Directional light CSM Shadow Map
        if (cameraConfigs.enableMainLightShadowMap) {
            assert(!!mainLight);
            this._addCascadedShadowMapPass(ppl, pplConfigs, id, mainLight, camera);
        }

        // Spot light shadow maps (Mobile or MSAA)
        if (cameraConfigs.enableSingleForwardPass) {
            // Currently, only support 1 spot light with shadow map on mobile platform.
            // TODO(zhouzhenglong): Relex this limitation.
            this.forwardLighting.addSpotlightShadowPasses(
                ppl, camera, pplConfigs.mobileMaxSpotLightShadowMaps);
        }

        this._tryAddReflectionProbePasses(ppl, cameraConfigs, id, mainLight, camera.scene, camera);

        if (cameraConfigs.remainingPasses > 0 || cameraConfigs.enableShadingScale || cameraConfigs.enableSSR) {
            context.colorName = cameraConfigs.enableShadingScale
                ? `ScaledRadiance0_${cameraConfigs.renderTargetId}`
                : `Radiance0_${id}`;
            context.depthStencilName = cameraConfigs.enableShadingScale
                ? `ScaledSceneDepth_${cameraConfigs.renderTargetId}`
                : `SceneDepth_${id}`;
        } else {
            context.colorName = cameraConfigs.colorName;
            context.depthStencilName = cameraConfigs.depthStencilName;
        }

        const pass = this._addForwardRadiancePasses(
            ppl, pplConfigs, cameraConfigs, id, camera,
            cameraConfigs.width, cameraConfigs.height, mainLight,
            context.colorName, context.depthStencilName,
            !cameraConfigs.enableMSAA,
            cameraConfigs.enableStoreSceneDepth ? StoreOp.STORE : StoreOp.DISCARD);

        if (!cameraConfigs.enableStoreSceneDepth) {
            context.depthStencilName = '';
        }

        if (cameraConfigs.remainingPasses === 0 && (cameraConfigs.enableShadingScale || cameraConfigs.enableSSR)) {
            return addCopyToScreenPass(ppl, pplConfigs, cameraConfigs, context.colorName);
        } else {
            return pass;
        }
    }
    private _addCascadedShadowMapPass(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        id: number,
        light: renderer.scene.DirectionalLight,
        camera: renderer.scene.Camera,
    ): void {
        const QueueHint = rendering.QueueHint;
        const SceneFlags = rendering.SceneFlags;
        // ----------------------------------------------------------------
        // Dynamic states
        // ----------------------------------------------------------------
        const shadowSize = ppl.pipelineSceneData.shadows.size;
        const width = shadowSize.x;
        const height = shadowSize.y;

        const viewport = this._viewport;
        viewport.left = viewport.top = 0;
        viewport.width = width;
        viewport.height = height;

        // ----------------------------------------------------------------
        // CSM Shadow Map
        // ----------------------------------------------------------------
        const pass = ppl.addRenderPass(width, height, 'default');
        pass.name = 'CascadedShadowMap';
        pass.addRenderTarget(`ShadowMap${id}`, LoadOp.CLEAR, StoreOp.STORE, new Color(1, 1, 1, 1));
        pass.addDepthStencil(`ShadowDepth${id}`, LoadOp.CLEAR, StoreOp.DISCARD);
        const csmLevel = ppl.pipelineSceneData.csmSupported ? light.csmLevel : 1;

        // Add shadow map viewports
        for (let level = 0; level !== csmLevel; ++level) {
            getCsmMainLightViewport(light, width, height, level, this._viewport, pplConfigs.screenSpaceSignY);
            const queue = pass.addQueue(QueueHint.NONE, 'shadow-caster');
            if (!pplConfigs.isWebGPU) { // Temporary workaround for WebGPU
                queue.setViewport(this._viewport);
            }
            queue
                .addScene(camera, SceneFlags.OPAQUE | SceneFlags.MASK | SceneFlags.SHADOW_CASTER)
                .useLightFrustum(light, level);
        }
    }
    private _tryAddReflectionProbePasses(
        ppl: rendering.BasicPipeline,
        cameraConfigs: Readonly<CameraConfigs & ForwardPassConfigs>,
        id: number,
        mainLight: renderer.scene.DirectionalLight | null,
        scene: renderer.RenderScene | null,
        sourceCamera: renderer.scene.Camera,
    ): void {
        const reflectionProbeManager = cclegacy.internal.reflectionProbeManager as ReflectionProbeManager | undefined;
        if (!reflectionProbeManager) {
            return;
        }
        const ResourceResidency = rendering.ResourceResidency;
        const probes = reflectionProbeManager.getProbes();
        const maxProbeCount = 4;
        let probeID = 0;
        for (const probe of probes) {
            if (!probe.needRender) {
                continue;
            }
            const area = probe.renderArea();
            const width = Math.max(Math.floor(area.x), 1);
            const height = Math.max(Math.floor(area.y), 1);

            if (probe.probeType === renderer.scene.ProbeType.PLANAR) {
                if (!cameraConfigs.enablePlanarReflectionProbe) {
                    continue;
                }
                let reflectionCamera = probe.camera;
                if (EDITOR && sourceCamera.cameraUsage === CameraUsage.PREVIEW) {
                    reflectionCamera = probe.renderPreviewPlanarReflection(sourceCamera);
                }

                // Native scene queues require the capture camera to reference the rendered scene.
                // Preserve its enabled state since attachToScene() implicitly enables the camera.
                if (reflectionCamera.scene !== scene) {
                    const enabled = reflectionCamera.enabled;
                    reflectionCamera.attachToScene(scene);
                    reflectionCamera.enabled = enabled;
                }


                const window: renderer.RenderWindow = probe.realtimePlanarTexture!.window!;
                const colorName = `PlanarProbeRT${probeID}`;
                const depthStencilName = `PlanarProbeDS${probeID}`;
                // ProbeResource
                ppl.addRenderWindow(colorName,
                    cameraConfigs.radianceFormat, width, height, window);
                ppl.addDepthStencil(depthStencilName,
                    gfx.Format.DEPTH_STENCIL, width, height, ResourceResidency.MEMORYLESS);

                // Rendering
                const probePass = ppl.addRenderPass(width, height, 'default');
                probePass.name = `PlanarReflectionProbe${probeID}`;
                this._buildReflectionProbePass(probePass, cameraConfigs, id, reflectionCamera, probe,
                    colorName, depthStencilName, mainLight);
            } else if (EDITOR) {
                for (let faceIdx = 0; faceIdx < probe.bakedCubeTextures.length; faceIdx++) {
                    probe.updateCameraDir(faceIdx);
                    const window: renderer.RenderWindow = probe.bakedCubeTextures[faceIdx].window!;
                    const colorName = `CubeProbeRT${probeID}${faceIdx}`;
                    const depthStencilName = `CubeProbeDS${probeID}${faceIdx}`;
                    // ProbeResource
                    ppl.addRenderWindow(colorName,
                        cameraConfigs.radianceFormat, width, height, window);
                    ppl.addDepthStencil(depthStencilName,
                        gfx.Format.DEPTH_STENCIL, width, height, ResourceResidency.MEMORYLESS);

                    // Rendering
                    const probePass = ppl.addRenderPass(width, height, 'default');
                    probePass.name = `CubeProbe${probeID}${faceIdx}`;
                    this._buildReflectionProbePass(probePass, cameraConfigs, id, probe.camera, probe,
                        colorName, depthStencilName, mainLight);
                }
                probe.needRender = false;
            }
            ++probeID;
            if (probeID === maxProbeCount) {
                break;
            }
        }
    }
    private _buildReflectionProbePass(
        pass: rendering.BasicRenderPassBuilder,
        cameraConfigs: Readonly<CameraConfigs & ForwardPassConfigs>,
        id: number,
        camera: renderer.scene.Camera,
        probe: renderer.scene.ReflectionProbe,
        colorName: string,
        depthStencilName: string,
        mainLight: renderer.scene.DirectionalLight | null,
    ): void {
        const QueueHint = rendering.QueueHint;
        const SceneFlags = rendering.SceneFlags;
        // set viewport
        const colorStoreOp = cameraConfigs.enableMSAA ? StoreOp.DISCARD : StoreOp.STORE;

        // bind output render target
        if (forwardNeedClearColor(camera)) {
            this._reflectionProbeClearColor.x = camera.clearColor.x;
            this._reflectionProbeClearColor.y = camera.clearColor.y;
            this._reflectionProbeClearColor.z = camera.clearColor.z;
            const clearColor = rendering.packRGBE(this._reflectionProbeClearColor);
            this._clearColor.x = clearColor.x;
            this._clearColor.y = clearColor.y;
            this._clearColor.z = clearColor.z;
            this._clearColor.w = clearColor.w;
            pass.addRenderTarget(colorName, LoadOp.CLEAR, colorStoreOp, this._clearColor);
        } else {
            pass.addRenderTarget(colorName, LoadOp.LOAD, colorStoreOp);
        }

        // bind depth stencil buffer
        if (camera.clearFlag & ClearFlagBit.DEPTH_STENCIL) {
            pass.addDepthStencil(
                depthStencilName,
                LoadOp.CLEAR,
                StoreOp.DISCARD,
                camera.clearDepth,
                camera.clearStencil,
                camera.clearFlag & ClearFlagBit.DEPTH_STENCIL,
            );
        } else {
            pass.addDepthStencil(depthStencilName, LoadOp.LOAD, StoreOp.DISCARD);
        }

        // Set shadow map if enabled
        if (cameraConfigs.enableMainLightShadowMap) {
            pass.addTexture(`ShadowMap${id}`, 'cc_shadowMap');
        }

        // TODO(zhouzhenglong): Separate OPAQUE and MASK queue

        // add opaque and mask queue
        const lightInfo = new rendering.LightInfo(mainLight || null, 0, false, probe);
        pass.addQueue(QueueHint.NONE, 'reflect-map') // Currently we put OPAQUE and MASK into one queue, so QueueHint is NONE
            .addSceneOfCamera(camera,
                lightInfo,
                SceneFlags.OPAQUE | SceneFlags.MASK | SceneFlags.REFLECTION_PROBE);
    }
    private _addForwardRadiancePasses(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: Readonly<CameraConfigs & ForwardPassConfigs>,
        id: number,
        camera: renderer.scene.Camera,
        width: number,
        height: number,
        mainLight: renderer.scene.DirectionalLight | null,
        colorName: string,
        depthStencilName: string,
        disableMSAA: boolean = false,
        depthStencilStoreOp: gfx.StoreOp = StoreOp.DISCARD,
    ): rendering.BasicRenderPassBuilder {
        const QueueHint = rendering.QueueHint;
        const SceneFlags = rendering.SceneFlags;
        // ----------------------------------------------------------------
        // Dynamic states
        // ----------------------------------------------------------------
        // Prepare camera clear color
        const clearColor = camera.clearColor; // Reduce C++/TS interop
        this._clearColor.x = clearColor.x;
        this._clearColor.y = clearColor.y;
        this._clearColor.z = clearColor.z;
        this._clearColor.w = clearColor.w;

        this.forwardLighting.drawViewport = cameraConfigs.enableShadingScale && !isFullViewport(cameraConfigs)
            ? cameraConfigs.renderViewport : null;

        // MSAA
        const enableMSAA = !disableMSAA && cameraConfigs.enableMSAA;
        assert(!enableMSAA || cameraConfigs.enableSingleForwardPass);

        // ----------------------------------------------------------------
        // Forward Lighting (Main Directional Light)
        // ----------------------------------------------------------------
        const ssr = cameraConfigs.enableSSR ? cameraConfigs.settings.ssr : undefined;
        const opaqueColor = ssr
            ? getPingPongRenderTarget(colorName, cameraConfigs.enableShadingScale ? 'ScaledRadiance' : 'Radiance', cameraConfigs.renderTargetId)
            : colorName;
        const opaqueDepthStoreOp = ssr ? StoreOp.STORE : depthStencilStoreOp;
        let pass = cameraConfigs.enableSingleForwardPass
            ? this._addForwardSingleRadiancePass(ppl, pplConfigs, cameraConfigs,
                id, camera, enableMSAA, width, height, mainLight,
                opaqueColor, depthStencilName, opaqueDepthStoreOp)
            : this._addForwardMultipleRadiancePasses(ppl, cameraConfigs,
                id, camera, width, height, mainLight,
                opaqueColor, depthStencilName, opaqueDepthStoreOp);

        // Planar Shadow
        if (cameraConfigs.enableMainLightPlanarShadowMap) {
            this._addPlanarShadowQueue(camera, mainLight, pass);
        }

        if (ssr) {
            if (enableMSAA) {
                const samples = cameraConfigs.settings.msaa.sampleCount;
                const suffix = `${cameraConfigs.renderTargetId}_x${samples}`;
                const msaaColor = `SsrMsaaRadiance${suffix}`;
                const receiver = ppl.addMultisampleRenderPass(width, height, samples, 0, 'cc-ssr');
                receiver.addRenderTarget(msaaColor, LoadOp.LOAD, StoreOp.STORE);
                this._addSSRReceiver(ppl, receiver, camera, ssr, opaqueColor, depthStencilName, true);

                // Transparent geometry uses the default layout and the original per-sample depth.
                const transparent = ppl.addMultisampleRenderPass(width, height, samples, 0, 'default');
                transparent.addRenderTarget(msaaColor, LoadOp.LOAD, StoreOp.DISCARD);
                transparent.addDepthStencil(`SsrMsaaDepthStencil${suffix}`, LoadOp.LOAD, StoreOp.DISCARD);
                transparent.resolveRenderTarget(msaaColor, colorName);
                pass = transparent;
            } else {
                this._addScreenSpaceReflections(ppl, cameraConfigs, camera, ssr, opaqueColor, depthStencilName, colorName);
                // The single-sample depth can only be attached after the receiver has finished sampling it.
                pass = ppl.addRenderPass(width, height, 'default');
                pass.addRenderTarget(colorName, LoadOp.LOAD, StoreOp.STORE);
                pass.addDepthStencil(depthStencilName, LoadOp.LOAD, depthStencilStoreOp);
            }
            pass.name = 'ForwardTransparentAfterSSR';
            pass.setViewport(cameraConfigs.renderViewport);
            if (cameraConfigs.enableMainLightShadowMap) {
                pass.addTexture(`ShadowMap${id}`, 'cc_shadowMap');
            }
        }

        // ----------------------------------------------------------------
        // Forward Lighting (Blend)
        // ----------------------------------------------------------------
        // Add transparent queue

        const sceneFlags = SceneFlags.BLEND |
            (cameraConfigs.scaleUIWithScene && !cameraConfigs.drawUIAfterToneMapping ? SceneFlags.UI : SceneFlags.NONE) |
            (camera.geometryRenderer
                ? SceneFlags.GEOMETRY
                : SceneFlags.NONE);

        this.forwardLighting.addQueue(pass, QueueHint.BLEND)
            .addScene(camera, sceneFlags, mainLight || undefined);

        return pass;
    }
    private _addScreenSpaceReflections(
        ppl: rendering.BasicPipeline,
        cameraConfigs: Readonly<CameraConfigs>,
        camera: renderer.scene.Camera,
        ssr: Readonly<SSR>,
        opaqueColor: string,
        sceneDepth: string,
        outputColor: string,
    ): void {
        const { width, height, copyAndTonemapMaterial } = cameraConfigs;
        assert(!!copyAndTonemapMaterial);
        const copy = ppl.addRenderPass(width, height, 'cc-tone-mapping');
        copy.name = 'CopyOpaqueColorForSSR';
        copy.addRenderTarget(outputColor, LoadOp.CLEAR, StoreOp.STORE, sClearColorTransparentBlack);
        copy.addTexture(opaqueColor, 'inputTexture');
        copy.setVec4('uvRect', cameraConfigs.uvRect);
        copy.addQueue(rendering.QueueHint.OPAQUE).addFullscreenQuad(copyAndTonemapMaterial, 1);

        const receiver = ppl.addRenderPass(width, height, 'cc-ssr');
        receiver.addRenderTarget(outputColor, LoadOp.LOAD, StoreOp.STORE);
        this._addSSRReceiver(ppl, receiver, camera, ssr, opaqueColor, sceneDepth, false);
    }
    private _addSSRReceiver(
        ppl: rendering.BasicPipeline,
        receiver: rendering.BasicRenderPassBuilder,
        camera: renderer.scene.Camera,
        ssr: Readonly<SSR>,
        opaqueColor: string,
        sceneDepth: string,
        multisampled: boolean,
    ): void {
        receiver.name = 'ScreenSpaceReflections';
        receiver.addTexture(opaqueColor, 'ssrSceneColor');
        receiver.addTexture(sceneDepth, 'ssrSceneDepth');
        const caps = ppl.device.capabilities;
        const steps = ssrStepCounts[ssr.quality] ?? ssrStepCounts[SSRQuality.Medium];
        this._ssrParams.set(ssr.intensity, ssr.maxRoughness, ssr.maxDistance, ssr.thickness);
        this._ssrTraceParams.set(steps, caps.clipSpaceMinZ, caps.clipSpaceSignY * caps.screenSpaceSignY, multisampled ? 1 : 0);
        receiver.setVec4('ssrParams', this._ssrParams);
        receiver.setVec4('ssrTraceParams', this._ssrTraceParams);
        // The receiver material uses a replace blend. The blend queue excludes
        // the skybox, which is otherwise submitted to every opaque scene queue.
        receiver.addQueue(rendering.QueueHint.BLEND, 'ssr-receiver')
            .addScene(camera, rendering.SceneFlags.BLEND, camera.scene!.mainLight || undefined);
    }
    private _addForwardSingleRadiancePass(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: Readonly<CameraConfigs & ForwardPassConfigs>,
        id: number,
        camera: renderer.scene.Camera,
        enableMSAA: boolean,
        width: number,
        height: number,
        mainLight: renderer.scene.DirectionalLight | null,
        colorName: string,
        depthStencilName: string,
        depthStencilStoreOp: gfx.StoreOp
    ): rendering.BasicRenderPassBuilder {
        assert(cameraConfigs.enableSingleForwardPass);
        // ----------------------------------------------------------------
        // Forward Lighting (Main Directional Light)
        // ----------------------------------------------------------------
        if (enableMSAA) {
            // 一些后端不会在尺寸不变时重建多采样纹理，按采样数区分附件。
            const sampleCount = cameraConfigs.settings.msaa.sampleCount;
            const suffix = `${cameraConfigs.renderTargetId}_x${sampleCount}`;
            const ssr = cameraConfigs.enableSSR;
            const prefix = ssr ? 'SsrMsaa' : 'Msaa';
            const msaaRadianceName = `${prefix}Radiance${suffix}`;
            const msaaDepthStencilName = `${prefix}DepthStencil${suffix}`;
            const targets = cameraConfigs.targets;
            const sampleKey = ssr ? 'ssrMsaaSamples' : 'msaaSamples';
            if (targets[sampleKey] !== sampleCount) {
                const { ResourceFlags, ResourceResidency } = rendering;
                // SSR reloads the original samples after resolving opaque color and depth.
                const residency = ssr ? ResourceResidency.MANAGED : ResourceResidency.MEMORYLESS;
                ppl.addTexture(msaaRadianceName, TextureType.TEX2D, cameraConfigs.radianceFormat, width, height, 1, 1, 1,
                    sampleCount, ResourceFlags.COLOR_ATTACHMENT, residency);
                ppl.addTexture(msaaDepthStencilName, TextureType.TEX2D, Format.DEPTH_STENCIL, width, height, 1, 1, 1,
                    sampleCount, ResourceFlags.DEPTH_STENCIL_ATTACHMENT, residency);
                targets[sampleKey] = sampleCount;
            }

            let msPass = ppl.addMultisampleRenderPass(width, height, sampleCount, 0, 'default');
            msPass.name = 'MsaaForwardPass';

            this._buildForwardMainLightPass(msPass, cameraConfigs, id, camera,
                msaaRadianceName, msaaDepthStencilName, ssr ? StoreOp.STORE : StoreOp.DISCARD, mainLight);

            this.forwardLighting.addLightQueues(msPass, camera, pplConfigs.mobileMaxSpotLightShadowMaps);
            if (ssr && !pplConfigs.isMobile) {
                // Offscreen MSAA must preserve desktop forward lighting. Resolve
                // once after the last additive pass so SSR sees all the lights.
                msPass = this.forwardLighting.addRemainingSpotlights(ppl, camera, msPass,
                    pplConfigs.mobileMaxSpotLightShadowMaps, sampleCount, cameraConfigs.renderViewport,
                    msaaRadianceName, msaaDepthStencilName);
            }
            msPass.resolveRenderTarget(msaaRadianceName, colorName);
            if (ssr) {
                // SSR reads the resolved opaque pass without redrawing the scene.
                msPass.resolveDepthStencil(msaaDepthStencilName, depthStencilName,
                    gfx.ResolveMode.SAMPLE_ZERO, gfx.ResolveMode.SAMPLE_ZERO);
            }

            return msPass;
        }

        const pass = ppl.addRenderPass(width, height, 'default');
        pass.name = 'ForwardPass';
        this._buildForwardMainLightPass(pass, cameraConfigs, id, camera,
            colorName, depthStencilName, depthStencilStoreOp, mainLight);
        this.forwardLighting.addLightQueues(pass, camera, pplConfigs.mobileMaxSpotLightShadowMaps);

        return pass;
    }
    private _addForwardMultipleRadiancePasses(
        ppl: rendering.BasicPipeline,
        cameraConfigs: Readonly<CameraConfigs & ForwardPassConfigs>,
        id: number,
        camera: renderer.scene.Camera,
        width: number,
        height: number,
        mainLight: renderer.scene.DirectionalLight | null,
        colorName: string,
        depthStencilName: string,
        depthStencilStoreOp: gfx.StoreOp
    ): rendering.BasicRenderPassBuilder {
        assert(!cameraConfigs.enableSingleForwardPass);

        // Forward Lighting (Main Directional Light)
        let pass = ppl.addRenderPass(width, height, 'default');
        pass.name = 'ForwardPass';

        const firstStoreOp = this.forwardLighting.isMultipleLightPassesNeeded()
            ? StoreOp.STORE
            : depthStencilStoreOp;

        this._buildForwardMainLightPass(pass, cameraConfigs,
            id, camera, colorName, depthStencilName, firstStoreOp, mainLight);

        // Forward Lighting (Additive Lights)
        pass = this.forwardLighting
            .addLightPasses(colorName, depthStencilName, depthStencilStoreOp,
                id, width, height, camera, cameraConfigs.renderViewport, ppl, pass);

        return pass;
    }
    private _buildForwardMainLightPass(
        pass: rendering.BasicRenderPassBuilder,
        cameraConfigs: Readonly<CameraConfigs & ForwardPassConfigs>,
        id: number,
        camera: renderer.scene.Camera,
        colorName: string,
        depthStencilName: string,
        depthStencilStoreOp: gfx.StoreOp,
        mainLight: renderer.scene.DirectionalLight | null,
        scene: renderer.RenderScene | null = null,
    ): void {
        const QueueHint = rendering.QueueHint;
        const SceneFlags = rendering.SceneFlags;
        if (!this.forwardLighting.drawViewport) {
            pass.setViewport(cameraConfigs.renderViewport);
        }

        const colorStoreOp = cameraConfigs.enableMSAA && !cameraConfigs.enableSSR ? StoreOp.DISCARD : StoreOp.STORE;

        // bind output render target
        if (forwardNeedClearColor(camera)) {
            pass.addRenderTarget(colorName, LoadOp.CLEAR, colorStoreOp, this._clearColor);
        } else {
            pass.addRenderTarget(colorName, LoadOp.LOAD, colorStoreOp);
        }

        // bind depth stencil buffer
        if (DEBUG) {
            if (colorName === cameraConfigs.colorName &&
                depthStencilName !== cameraConfigs.depthStencilName) {
                warn('Default framebuffer cannot use custom depth stencil buffer');
            }
        }

        if (camera.clearFlag & ClearFlagBit.DEPTH_STENCIL) {
            pass.addDepthStencil(
                depthStencilName,
                LoadOp.CLEAR,
                depthStencilStoreOp,
                camera.clearDepth,
                camera.clearStencil,
                camera.clearFlag & ClearFlagBit.DEPTH_STENCIL,
            );
        } else {
            pass.addDepthStencil(depthStencilName, LoadOp.LOAD, depthStencilStoreOp);
        }

        // Set shadow map if enabled
        if (cameraConfigs.enableMainLightShadowMap) {
            pass.addTexture(`ShadowMap${id}`, 'cc_shadowMap');
        }

        // TODO(zhouzhenglong): Separate OPAQUE and MASK queue

        // add opaque and mask queue
        this.forwardLighting.addQueue(pass, QueueHint.NONE)
            .addScene(camera,
                SceneFlags.OPAQUE | SceneFlags.MASK,
                mainLight || undefined,
                scene ? scene : undefined);
    }
    private _addPlanarShadowQueue(
        camera: renderer.scene.Camera,
        mainLight: renderer.scene.DirectionalLight | null,
        pass: rendering.BasicRenderPassBuilder,
    ) {
        const QueueHint = rendering.QueueHint;
        const SceneFlags = rendering.SceneFlags;
        this.forwardLighting.addQueue(pass, QueueHint.BLEND, 'planar-shadow')
            .addScene(
                camera,
                SceneFlags.SHADOW_CASTER | SceneFlags.PLANAR_SHADOW | SceneFlags.BLEND,
                mainLight || undefined,
            );
    }
    private readonly forwardLighting = new ForwardLighting();
    private _ssrSampleDevice: gfx.Device | null = null;
    private readonly _ssrSampleCounts = new Map<number, number[]>();
    private readonly _ssrParams = new Vec4();
    private readonly _ssrTraceParams = new Vec4();
    private readonly _viewport = new Viewport();
    private readonly _clearColor = new Color(0, 0, 0, 1);
    private readonly _reflectionProbeClearColor = new Vec3(0, 0, 0);
}

export interface BloomPassConfigs {
    enableBloom: boolean;
}

function downSize(size: number, scale: number): number {
    return Math.max(Math.floor(size * scale), 1);
}

interface RenderTextureDesc {
    name: string;
    width: number;
    height: number;
}

export class BuiltinBloomPassBuilder implements rendering.PipelinePassBuilder {
    getConfigOrder(): number {
        return 0;
    }
    getRenderOrder(): number {
        return 200;
    }
    configCamera(
        camera: Readonly<renderer.scene.Camera>,
        pipelineConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & BloomPassConfigs): void {
        const { bloom } = cameraConfigs.settings;
        const hasValidMaterial = (
            bloom.type === BloomType.KawaseDualFilter && !!bloom.kawaseFilterMaterial ||
            bloom.type === BloomType.MipmapFilter && !!bloom.mipmapFilterMaterial
        );
        cameraConfigs.enableBloom = bloom.enabled && hasValidMaterial;

        if (cameraConfigs.enableBloom) {
            ++cameraConfigs.remainingPasses;
        }
    }
    private _ensureBloomTargets(ppl: rendering.BasicPipeline, cameraConfigs: Readonly<CameraConfigs>): void {
        const { targets } = cameraConfigs;
        const { width, height, settings: { bloom } } = cameraConfigs;
        const id = cameraConfigs.renderTargetId;
        const format = cameraConfigs.radianceFormat;

        if (bloom.type === BloomType.KawaseDualFilter) {
            if (targets.kawaseIterations === bloom.iterations) return;
            let bloomWidth = width;
            let bloomHeight = height;
            for (let i = 0; i !== bloom.iterations + 1; ++i) {
                bloomWidth = Math.max(Math.floor(bloomWidth / 2), 1);
                bloomHeight = Math.max(Math.floor(bloomHeight / 2), 1);
                ppl.addRenderTarget(`BloomTex${id}_${i}`, format, bloomWidth, bloomHeight);
            }
            targets.kawaseIterations = bloom.iterations;
        } else if (bloom.type === BloomType.MipmapFilter) {
            if (targets.mipmap?.down.length === bloom.iterations) return;
            // 按实际层级命名。同窗原生尺寸相机可能使用不同的迭代次数。
            const down: RenderTextureDesc[] = [];
            const up: RenderTextureDesc[] = [];
            const iterations = bloom.iterations;
            for (let i = 0; i < iterations; ++i) {
                const downScale = Math.pow(0.5, i + 2);
                down[i] = this.createTexture(ppl, `DownSampleColor${id}_${i}`,
                    downSize(width, downScale), downSize(height, downScale), format);
                const level = iterations - i - 1;
                if (level > 0) {
                    const upScale = Math.pow(0.5, level);
                    up[i] = this.createTexture(ppl, `UpSampleColor${id}_${level}`,
                        downSize(width, upScale), downSize(height, upScale), format);
                }
            }
            const prefilter = this.createTexture(ppl, `PrefilterColor${id}`,
                downSize(width, 0.5), downSize(height, 0.5), format);
            targets.mipmap = { prefilter, down, up };
        }
    }
    private createTexture(
        ppl: rendering.BasicPipeline,
        name: string, width: number, height: number, format: number): RenderTextureDesc {
        const desc = { name, width, height };
        ppl.addRenderTarget(desc.name, format, desc.width, desc.height);
        return desc;
    }

    setup(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & BloomPassConfigs,
        camera: renderer.scene.Camera,
        context: PipelineContext,
        prevRenderPass?: rendering.BasicRenderPassBuilder)
        : rendering.BasicRenderPassBuilder | undefined {
        if (!cameraConfigs.enableBloom) {
            return prevRenderPass;
        }

        --cameraConfigs.remainingPasses;
        assert(cameraConfigs.remainingPasses >= 0);

        // 材质可能在窗口大小不变时才就绪，始终在首次使用采样链之前检查。
        this._ensureBloomTargets(ppl, cameraConfigs);
        const bloom = cameraConfigs.settings.bloom;
        const id = cameraConfigs.renderTargetId;

        switch (bloom.type) {
            case BloomType.KawaseDualFilter: {
                const material = bloom.kawaseFilterMaterial;
                assert(!!material);
                return this._addKawaseDualFilterBloomPasses(
                    ppl, pplConfigs,
                    cameraConfigs,
                    cameraConfigs.settings,
                    material,
                    id,
                    cameraConfigs.width,
                    cameraConfigs.height,
                    context.colorName);
            }
            case BloomType.MipmapFilter: {
                const material = bloom.mipmapFilterMaterial;
                assert(!!material);
                return this._addMipmapFilterBloomPasses(
                    ppl, pplConfigs,
                    cameraConfigs,
                    cameraConfigs.settings,
                    material,
                    cameraConfigs.width,
                    cameraConfigs.height,
                    context.colorName);
            }
            default:
                return prevRenderPass;
        }
    }
    private _addKawaseDualFilterBloomPasses(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & Readonly<BloomPassConfigs>,
        settings: PipelineSettings,
        bloomMaterial: Material,
        id: number | string,
        width: number,
        height: number,
        radianceName: string,
    ): rendering.BasicRenderPassBuilder {
        const QueueHint = rendering.QueueHint;
        // Based on Kawase Dual Filter Blur. Saves bandwidth on mobile devices.
        // eslint-disable-next-line max-len
        // https://community.arm.com/cfs-file/__key/communityserver-blogs-components-weblogfiles/00-00-00-20-66/siggraph2015_2D00_mmg_2D00_marius_2D00_slides.pdf

        // Size: [prefilter(1/2), downsample(1/4), downsample(1/8), downsample(1/16), ...]
        const iterations = settings.bloom.iterations;
        const sizeCount = iterations + 1;
        this._bloomWidths.length = sizeCount;
        this._bloomHeights.length = sizeCount;
        this._bloomWidths[0] = Math.max(Math.floor(width / 2), 1);
        this._bloomHeights[0] = Math.max(Math.floor(height / 2), 1);
        for (let i = 1; i !== sizeCount; ++i) {
            this._bloomWidths[i] = Math.max(Math.floor(this._bloomWidths[i - 1] / 2), 1);
            this._bloomHeights[i] = Math.max(Math.floor(this._bloomHeights[i - 1] / 2), 1);
        }

        // Bloom texture names
        this._bloomTexNames.length = sizeCount;
        for (let i = 0; i !== sizeCount; ++i) {
            this._bloomTexNames[i] = `BloomTex${id}_${i}`;
        }

        // Setup bloom parameters
        this._bloomParams.x = pplConfigs.useFloatOutput ? 1 : 0;
        this._bloomParams.y = 0; // unused
        this._bloomParams.z = settings.bloom.threshold;
        this._bloomParams.w = settings.bloom.enableAlphaMask ? 1 : 0;

        // Prefilter pass
        const prefilterPass = ppl.addRenderPass(this._bloomWidths[0], this._bloomHeights[0], 'cc-bloom-prefilter');
        prefilterPass.addRenderTarget(
            this._bloomTexNames[0],
            LoadOp.CLEAR,
            StoreOp.STORE,
            this._clearColorTransparentBlack,
        );
        prefilterPass.addTexture(radianceName, 'inputTexture');
        prefilterPass.setVec4('bloomParams', this._bloomParams);
        prefilterPass
            .addQueue(QueueHint.OPAQUE)
            .addFullscreenQuad(bloomMaterial, 0);

        // Downsample passes
        for (let i = 1; i !== sizeCount; ++i) {
            const downPass = ppl.addRenderPass(this._bloomWidths[i], this._bloomHeights[i], 'cc-bloom-downsample');
            downPass.addRenderTarget(this._bloomTexNames[i], LoadOp.CLEAR, StoreOp.STORE, this._clearColorTransparentBlack);
            downPass.addTexture(this._bloomTexNames[i - 1], 'bloomTexture');
            this._bloomTexSize.x = this._bloomWidths[i - 1];
            this._bloomTexSize.y = this._bloomHeights[i - 1];
            downPass.setVec4('bloomTexSize', this._bloomTexSize);
            downPass
                .addQueue(QueueHint.OPAQUE)
                .addFullscreenQuad(bloomMaterial, 1);
        }

        // Upsample passes
        for (let i = iterations; i-- > 0;) {
            const upPass = ppl.addRenderPass(this._bloomWidths[i], this._bloomHeights[i], 'cc-bloom-upsample');
            upPass.addRenderTarget(this._bloomTexNames[i], LoadOp.CLEAR, StoreOp.STORE, this._clearColorTransparentBlack);
            upPass.addTexture(this._bloomTexNames[i + 1], 'bloomTexture');
            this._bloomTexSize.x = this._bloomWidths[i + 1];
            this._bloomTexSize.y = this._bloomHeights[i + 1];
            upPass.setVec4('bloomTexSize', this._bloomTexSize);
            upPass
                .addQueue(QueueHint.OPAQUE)
                .addFullscreenQuad(bloomMaterial, 2);
        }

        // Combine pass
        this._bloomParams.w = settings.bloom.intensity;
        const combinePass = ppl.addRenderPass(width, height, 'cc-bloom-combine');
        combinePass.addRenderTarget(radianceName, LoadOp.LOAD, StoreOp.STORE);
        combinePass.addTexture(this._bloomTexNames[0], 'bloomTexture');
        combinePass.setVec4('bloomParams', this._bloomParams);
        combinePass
            .addQueue(QueueHint.BLEND)
            .addFullscreenQuad(bloomMaterial, 3);

        if (cameraConfigs.remainingPasses === 0) {
            return addCopyToScreenPass(ppl, pplConfigs, cameraConfigs, radianceName);
        } else {
            return combinePass;
        }
    }
    private _addPass(
        ppl: rendering.BasicPipeline,
        width: number,
        height: number,
        layout: string,
        colorName: string,
        material: Material,
        passIndex: number,
        loadOp: gfx.LoadOp = LoadOp.CLEAR,
        clearColor: gfx.Color = sClearColorTransparentBlack,
        queueHint: rendering.QueueHint = rendering.QueueHint.OPAQUE): rendering.BasicRenderPassBuilder {
        const pass = ppl.addRenderPass(width, height, layout);
        pass.addRenderTarget(colorName, loadOp, StoreOp.STORE, clearColor);
        pass.addQueue(queueHint)
            .addFullscreenQuad(material, passIndex);
        return pass;
    }
    private _addMipmapFilterBloomPasses(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & Readonly<BloomPassConfigs>,
        settings: PipelineSettings,
        bloomMaterial: Material,
        width: number,
        height: number,
        radianceName: string,
    ): rendering.BasicRenderPassBuilder {
        // Setup bloom parameters
        this._bloomParams.x = pplConfigs.useFloatOutput ? 1 : 0;
        this._bloomParams.x = 0; // unused
        this._bloomParams.z = settings.bloom.threshold;
        this._bloomParams.w = settings.bloom.intensity;
        const { prefilter: prefilterInfo, down: downSampleInfos, up: upSampleInfos } = cameraConfigs.targets.mipmap!;

        // Prefilter pass
        let currSamplePass = this._addPass(
            ppl,
            prefilterInfo.width,
            prefilterInfo.height,
            'cc-bloom-mipmap-prefilter',
            prefilterInfo.name,
            bloomMaterial,
            0,
        );
        currSamplePass.addTexture(radianceName, 'mainTexture');
        currSamplePass.setVec4('bloomParams', this._bloomParams);

        // Downsample passes
        for (let i = 0; i < downSampleInfos.length; ++i) {
            const currInfo = downSampleInfos[i];
            const samplerSrc = i === 0 ? prefilterInfo : downSampleInfos[i - 1];
            const samplerSrcName = samplerSrc.name;
            this._bloomTexSize.x = 1 / samplerSrc.width;
            this._bloomTexSize.y = 1 / samplerSrc.height;
            currSamplePass = this._addPass(
                ppl,
                currInfo.width,
                currInfo.height,
                'cc-bloom-mipmap-downsample',
                currInfo.name,
                bloomMaterial,
                1,
            );
            currSamplePass.addTexture(samplerSrcName, 'mainTexture');
            currSamplePass.setVec4('bloomParams', this._bloomTexSize);
        }
        const lastIndex = downSampleInfos.length - 1;
        // Upsample passes
        for (let i = 0; i < upSampleInfos.length; i++) {
            const currInfo = upSampleInfos[i];
            const sampleSrc = i === 0 ? downSampleInfos[lastIndex] : upSampleInfos[i - 1];
            const sampleSrcName = sampleSrc.name;
            this._bloomTexSize.x = 1 / sampleSrc.width;
            this._bloomTexSize.y = 1 / sampleSrc.height;
            currSamplePass = this._addPass(
                ppl,
                currInfo.width,
                currInfo.height,
                'cc-bloom-mipmap-upsample',
                currInfo.name,
                bloomMaterial,
                2,
            );
            currSamplePass.addTexture(sampleSrcName, 'mainTexture');
            currSamplePass.addTexture(downSampleInfos[lastIndex - 1 - i].name, 'downsampleTexture');
            currSamplePass.setVec4('bloomParams', this._bloomTexSize);
        }

        // Combine pass
        const combinePass = this._addPass(
            ppl,
            width,
            height,
            'cc-bloom-mipmap-combine',
            radianceName,
            bloomMaterial,
            3,
            LoadOp.LOAD,
        );
        const result = upSampleInfos.length ? upSampleInfos[upSampleInfos.length - 1] : downSampleInfos[lastIndex];
        combinePass.addTexture(result.name, 'bloomTexture');
        combinePass.setVec4('bloomParams', this._bloomParams);
        if (cameraConfigs.remainingPasses === 0) {
            return addCopyToScreenPass(ppl, pplConfigs, cameraConfigs, radianceName);
        } else {
            return combinePass;
        }
    }

    // Bloom
    private readonly _clearColorTransparentBlack = new Color(0, 0, 0, 0);
    private readonly _bloomParams = new Vec4(0, 0, 0, 0);
    private readonly _bloomTexSize = new Vec4(0, 0, 0, 0);
    private readonly _bloomWidths: Array<number> = [];
    private readonly _bloomHeights: Array<number> = [];
    private readonly _bloomTexNames: Array<string> = [];
}

function hasVisibleUI(camera: renderer.scene.Camera): boolean {
    const batches = camera.scene!.batches;
    const visibility = camera.visibility;
    for (const batch of batches) {
        if (batch.visFlags & visibility) return true;
    }
    return false;
}

export interface ToneMappingPassConfigs {
    enableToneMapping: boolean;
    enableColorGrading: boolean;
}

export class BuiltinToneMappingPassBuilder implements rendering.PipelinePassBuilder {
    getConfigOrder(): number {
        return 0;
    }
    getRenderOrder(): number {
        return 300;
    }
    configCamera(
        camera: Readonly<renderer.scene.Camera>,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & ToneMappingPassConfigs): void {
        const settings = cameraConfigs.settings;

        cameraConfigs.enableColorGrading
            = settings.colorGrading.enabled
            && !!settings.colorGrading.material
            && !!settings.colorGrading.colorGradingMap;

        cameraConfigs.enableToneMapping
            = cameraConfigs.enableHDR // From Half to RGBA8
            || cameraConfigs.enableColorGrading; // Color grading

        if (cameraConfigs.enableToneMapping) {
            ++cameraConfigs.remainingPasses;
        }
    }
    setup(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & ToneMappingPassConfigs,
        camera: renderer.scene.Camera,
        context: PipelineContext,
        prevRenderPass?: rendering.BasicRenderPassBuilder)
        : rendering.BasicRenderPassBuilder | undefined {
        if (!cameraConfigs.enableToneMapping) {
            return prevRenderPass;
        }

        --cameraConfigs.remainingPasses;
        assert(cameraConfigs.remainingPasses >= 0);
        const last = cameraConfigs.remainingPasses === 0;
        // 色调映射和放大的先后顺序由相机配置决定，不能随 UI 批次显隐而切换。
        const scaledUI = cameraConfigs.drawUIAfterToneMapping;
        const fullscreen = isFullViewport(cameraConfigs);
        if (last && fullscreen && !scaledUI) {
            // The final fullscreen quad can tone-map and upscale directly into the window.
            const pass = this._addCopyAndTonemapPass(ppl, pplConfigs, cameraConfigs,
                cameraConfigs.nativeWidth, cameraConfigs.nativeHeight,
                context.colorName, cameraConfigs.colorName);
            pass.setViewport(cameraConfigs.viewport);
            return pass;
        }

        // 分屏、后续处理或缩放 UI 都需要先输出到相机尺寸的 LDR 目标。
        const { width, height, renderTargetId } = cameraConfigs;
        const prefix = cameraConfigs.enableShadingScale ? 'ScaledLdrColor' : 'LdrColor';
        const input = context.colorName;
        const ldr = getPingPongRenderTarget(input, prefix, renderTargetId);
        let pass = this._addCopyAndTonemapPass(ppl, pplConfigs, cameraConfigs, width, height, input, ldr);
        if (scaledUI && (!pplConfigs.isWeb || hasVisibleUI(camera))) {
            // Native 的 DRAW_2D 队列使用 default 阶段。全屏时可直接接在色调映射后，
            // 不必为可能为空的 UI 再创建一个 RenderPass。分屏仍需独立的缩放视口。
            if (pplConfigs.isWeb || !fullscreen) {
                pass = ppl.addRenderPass(width, height, 'default');
                pass.setViewport(cameraConfigs.renderViewport);
                pass.addRenderTarget(ldr, LoadOp.LOAD, StoreOp.STORE);
            }
            let depth = `ScaledSceneDepth_${renderTargetId}`;
            if (cameraConfigs.enableStoreSceneDepth) {
                // Mask 需要干净的模板。禁止清除后续 Pass 通过 context 引用的场景深度。
                const { targets } = cameraConfigs;
                if (!targets.uiDepth) {
                    targets.uiDepth = `ScaledUiDepth_${renderTargetId}`;
                    ppl.addDepthStencil(targets.uiDepth, Format.DEPTH_STENCIL, width, height);
                }
                depth = targets.uiDepth;
            }
            pass.addDepthStencil(depth, LoadOp.CLEAR, StoreOp.DISCARD,
                camera.clearDepth, camera.clearStencil, ClearFlagBit.DEPTH_STENCIL);
            pass.addQueue(rendering.QueueHint.BLEND, 'default', 'default').addScene(camera, rendering.SceneFlags.UI);
        }
        if (last) {
            return addCopyToScreenPass(ppl, pplConfigs, cameraConfigs, ldr);
        }
        context.colorName = ldr;
        return pass;
    }
    private _addCopyAndTonemapPass(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & ToneMappingPassConfigs,
        width: number,
        height: number,
        radianceName: string,
        colorName: string,
    ): rendering.BasicRenderPassBuilder {
        let pass: rendering.BasicRenderPassBuilder;
        const settings = cameraConfigs.settings;
        if (cameraConfigs.enableColorGrading) {
            assert(!!settings.colorGrading.material);
            assert(!!settings.colorGrading.colorGradingMap);

            const lutTex = settings.colorGrading.colorGradingMap;
            if (settings.colorGrading.material.getProperty('colorGradingMap') !== lutTex) {
                settings.colorGrading.material.setProperty('colorGradingMap', lutTex);
            }
            this._colorGradingTexSize.x = lutTex.width;
            this._colorGradingTexSize.y = lutTex.height;

            const isSquareMap = lutTex.width === lutTex.height;
            if (isSquareMap) {
                pass = ppl.addRenderPass(width, height, 'cc-color-grading-8x8');
            } else {
                pass = ppl.addRenderPass(width, height, 'cc-color-grading-nx1');
            }
            pass.addRenderTarget(colorName, LoadOp.CLEAR, StoreOp.STORE, sClearColorTransparentBlack);
            pass.addTexture(radianceName, 'sceneColorMap');
            pass.setVec2('lutTextureSize', this._colorGradingTexSize);
            pass.setFloat('contribute', settings.colorGrading.contribute);
            pass.addQueue(rendering.QueueHint.OPAQUE)
                .addFullscreenQuad(settings.colorGrading.material, isSquareMap ? 1 : 0);
        } else {
            pass = ppl.addRenderPass(width, height, 'cc-tone-mapping');
            pass.addRenderTarget(colorName, LoadOp.CLEAR, StoreOp.STORE, sClearColorTransparentBlack);
            pass.addTexture(radianceName, 'inputTexture');
            if (settings.toneMapping.material) {
                pass.addQueue(rendering.QueueHint.OPAQUE)
                    .addFullscreenQuad(settings.toneMapping.material, 0);
            } else {
                assert(!!cameraConfigs.copyAndTonemapMaterial);
                pass.addQueue(rendering.QueueHint.OPAQUE)
                    .addFullscreenQuad(cameraConfigs.copyAndTonemapMaterial, 0);
            }
        }
        return pass;
    }
    private readonly _colorGradingTexSize = new Vec2(0, 0);
}

export interface FXAAPassConfigs {
    enableFXAA: boolean;
}

export class BuiltinFXAAPassBuilder implements rendering.PipelinePassBuilder {
    getConfigOrder(): number {
        return 0;
    }
    getRenderOrder(): number {
        return 400;
    }
    configCamera(
        camera: Readonly<renderer.scene.Camera>,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & FXAAPassConfigs): void {
        cameraConfigs.enableFXAA
            = cameraConfigs.settings.fxaa.enabled
            && !!cameraConfigs.settings.fxaa.material;
        if (cameraConfigs.enableFXAA) {
            ++cameraConfigs.remainingPasses;
        }
    }
    setup(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & FXAAPassConfigs,
        camera: renderer.scene.Camera,
        context: PipelineContext,
        prevRenderPass?: rendering.BasicRenderPassBuilder)
        : rendering.BasicRenderPassBuilder | undefined {
        if (!cameraConfigs.enableFXAA) {
            return prevRenderPass;
        }
        --cameraConfigs.remainingPasses;
        assert(cameraConfigs.remainingPasses >= 0);

        const id = cameraConfigs.renderTargetId;
        const ldrColorPrefix = cameraConfigs.enableShadingScale
            ? `ScaledLdrColor`
            : `LdrColor`;
        const ldrColorName = getPingPongRenderTarget(context.colorName, ldrColorPrefix, id);

        assert(!!cameraConfigs.settings.fxaa.material);
        if (cameraConfigs.remainingPasses === 0) {
            if (cameraConfigs.enableShadingScale) {
                this._addFxaaPass(ppl, pplConfigs,
                    cameraConfigs.settings.fxaa.material,
                    cameraConfigs.width,
                    cameraConfigs.height,
                    context.colorName,
                    ldrColorName);
                return addCopyToScreenPass(ppl, pplConfigs, cameraConfigs, ldrColorName);
            } else if (!isFullViewport(cameraConfigs)) {
                // Sub-viewport camera: run FXAA into the full-window LDR RT, then copy only
                // the viewport rect to the screen (no full-window clear or stretch).
                this._addFxaaPass(ppl, pplConfigs,
                    cameraConfigs.settings.fxaa.material,
                    cameraConfigs.width,
                    cameraConfigs.height,
                    context.colorName,
                    ldrColorName);
                return addCopyToScreenPass(ppl, pplConfigs, cameraConfigs, ldrColorName);
            } else {
                assert(cameraConfigs.width === cameraConfigs.nativeWidth);
                assert(cameraConfigs.height === cameraConfigs.nativeHeight);
                return this._addFxaaPass(ppl, pplConfigs,
                    cameraConfigs.settings.fxaa.material,
                    cameraConfigs.width,
                    cameraConfigs.height,
                    context.colorName,
                    cameraConfigs.colorName);
            }
        } else {
            const inputColorName = context.colorName;
            context.colorName = ldrColorName;
            const lastPass = this._addFxaaPass(ppl, pplConfigs,
                cameraConfigs.settings.fxaa.material,
                cameraConfigs.width,
                cameraConfigs.height,
                inputColorName,
                ldrColorName);
            return lastPass;
        }
    }
    private _addFxaaPass(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        fxaaMaterial: Material,
        width: number,
        height: number,
        ldrColorName: string,
        colorName: string,
    ): rendering.BasicRenderPassBuilder {
        this._fxaaParams.x = width;
        this._fxaaParams.y = height;
        this._fxaaParams.z = 1 / width;
        this._fxaaParams.w = 1 / height;

        const pass = ppl.addRenderPass(width, height, 'cc-fxaa');
        pass.addRenderTarget(colorName, LoadOp.CLEAR, StoreOp.STORE, sClearColorTransparentBlack);
        pass.addTexture(ldrColorName, 'sceneColorMap');
        pass.setVec4('texSize', this._fxaaParams);
        pass.addQueue(rendering.QueueHint.OPAQUE)
            .addFullscreenQuad(fxaaMaterial, 0);
        return pass;
    }
    // FXAA
    private readonly _fxaaParams = new Vec4(0, 0, 0, 0);
}

export interface FSRPassConfigs {
    enableFSR: boolean;
}

export class BuiltinFsrPassBuilder implements rendering.PipelinePassBuilder {
    getConfigOrder(): number {
        return 0;
    }
    getRenderOrder(): number {
        return 500;
    }
    configCamera(
        camera: Readonly<renderer.scene.Camera>,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & FSRPassConfigs): void {
        // FSR (Depend on Shading scale)
        cameraConfigs.enableFSR = cameraConfigs.settings.fsr.enabled
            && !!cameraConfigs.settings.fsr.material
            && cameraConfigs.enableShadingScale
            && cameraConfigs.shadingScale < 1.0;

        if (cameraConfigs.enableFSR) {
            ++cameraConfigs.remainingPasses;
        }
    }
    setup(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & FSRPassConfigs,
        camera: renderer.scene.Camera,
        context: PipelineContext,
        prevRenderPass?: rendering.BasicRenderPassBuilder)
        : rendering.BasicRenderPassBuilder | undefined {
        if (!cameraConfigs.enableFSR) {
            return prevRenderPass;
        }
        --cameraConfigs.remainingPasses;

        const inputColorName = context.colorName;
        const isLastPass = cameraConfigs.remainingPasses === 0;
        // A sub-viewport camera can't write the window directly: render FSR into the
        // full-window UiColor RT, then copy the viewport rect to the screen.
        const useScreenCopyPass = isLastPass && !isFullViewport(cameraConfigs);
        const outputColorName
            = isLastPass && !useScreenCopyPass
                ? cameraConfigs.colorName
                : getPingPongRenderTarget(context.colorName, 'UiColor', cameraConfigs.renderWindowId);
        context.colorName = outputColorName;

        assert(!!cameraConfigs.settings.fsr.material);
        const pass = this._addFsrPass(ppl, pplConfigs, cameraConfigs,
            cameraConfigs.settings,
            cameraConfigs.settings.fsr.material,
            cameraConfigs.renderWindowId,
            cameraConfigs.width,
            cameraConfigs.height,
            inputColorName,
            cameraConfigs.nativeWidth,
            cameraConfigs.nativeHeight,
            outputColorName);
        return useScreenCopyPass
            ? addCopyToScreenPass(ppl, pplConfigs, cameraConfigs, outputColorName, true)
            : pass;
    }
    private _addFsrPass(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & FSRPassConfigs,
        settings: PipelineSettings,
        fsrMaterial: Material,
        id: number,
        width: number,
        height: number,
        inputColorName: string,
        nativeWidth: number,
        nativeHeight: number,
        outputColorName: string,
    ): rendering.BasicRenderPassBuilder {
        this._fsrTexSize.x = width;
        this._fsrTexSize.y = height;
        this._fsrTexSize.z = nativeWidth;
        this._fsrTexSize.w = nativeHeight;
        this._fsrParams.x = clamp(1.0 - settings.fsr.sharpness, 0.02, 0.98);

        const uiColorPrefix = 'UiColor';

        const fsrColorName = getPingPongRenderTarget(outputColorName, uiColorPrefix, id);

        const easuPass = ppl.addRenderPass(nativeWidth, nativeHeight, 'cc-fsr-easu');
        easuPass.addRenderTarget(fsrColorName, LoadOp.CLEAR, StoreOp.STORE, sClearColorTransparentBlack);
        easuPass.addTexture(inputColorName, 'outputResultMap');
        easuPass.setVec4('fsrTexSize', this._fsrTexSize);
        easuPass
            .addQueue(rendering.QueueHint.OPAQUE)
            .addFullscreenQuad(fsrMaterial, 0);

        const rcasPass = ppl.addRenderPass(nativeWidth, nativeHeight, 'cc-fsr-rcas');
        rcasPass.addRenderTarget(outputColorName, LoadOp.CLEAR, StoreOp.STORE, sClearColorTransparentBlack);
        rcasPass.addTexture(fsrColorName, 'outputResultMap');
        rcasPass.setVec4('fsrTexSize', this._fsrTexSize);
        rcasPass.setVec4('fsrParams', this._fsrParams);
        rcasPass
            .addQueue(rendering.QueueHint.OPAQUE)
            .addFullscreenQuad(fsrMaterial, 1);

        return rcasPass;
    }
    // FSR
    private readonly _fsrParams = new Vec4(0, 0, 0, 0);
    private readonly _fsrTexSize = new Vec4(0, 0, 0, 0);
}

export class BuiltinUiPassBuilder implements rendering.PipelinePassBuilder {
    getConfigOrder(): number {
        return 0;
    }
    getRenderOrder(): number {
        return 1000;
    }
    setup(
        ppl: rendering.BasicPipeline,
        pplConfigs: Readonly<PipelineConfigs>,
        cameraConfigs: CameraConfigs & FSRPassConfigs,
        camera: renderer.scene.Camera,
        context: PipelineContext,
        prevRenderPass?: rendering.BasicRenderPassBuilder)
        : rendering.BasicRenderPassBuilder | undefined {
        assert(!!prevRenderPass);

        // Web 的 UI 需要 default 阶段。HDR 色调映射和 LDR 下的 SSR 都可能以全屏复制结束。
        if (pplConfigs.isWeb && (cameraConfigs.enableHDR || cameraConfigs.enableSSR)
            && !cameraConfigs.scaleUIWithScene && hasVisibleUI(camera)) {
            prevRenderPass = ppl.addRenderPass(cameraConfigs.nativeWidth, cameraConfigs.nativeHeight, 'default');
            prevRenderPass.setViewport(cameraConfigs.viewport);
            prevRenderPass.addRenderTarget(cameraConfigs.colorName, LoadOp.LOAD, StoreOp.STORE);
            prevRenderPass.addDepthStencil(cameraConfigs.depthStencilName, LoadOp.CLEAR, StoreOp.DISCARD,
                camera.clearDepth, camera.clearStencil, ClearFlagBit.DEPTH_STENCIL);
        }

        // 已在缩放目标中绘制的 UI 不再提交到最终的复制通道。
        let flags = cameraConfigs.scaleUIWithScene ? rendering.SceneFlags.NONE : rendering.SceneFlags.UI;
        if (cameraConfigs.enableProfiler) {
            flags |= rendering.SceneFlags.PROFILER;
            prevRenderPass.showStatistics = true;
        }
        if (flags !== rendering.SceneFlags.NONE) {
            prevRenderPass
                .addQueue(rendering.QueueHint.BLEND, 'default', 'default')
                .addScene(camera, flags);
        }

        return prevRenderPass;
    }
}

if (rendering) {

    const { QueueHint, SceneFlags } = rendering;

    class BuiltinPipelineBuilder implements rendering.PipelineBuilder {
        private readonly _pipelineEvent: PipelineEventProcessor = cclegacy.director.root.pipelineEvent as PipelineEventProcessor;
        private readonly _forwardPass = new BuiltinForwardPassBuilder();
        private readonly _bloomPass = new BuiltinBloomPassBuilder();
        private readonly _toneMappingPass = new BuiltinToneMappingPassBuilder();
        private readonly _fxaaPass = new BuiltinFXAAPassBuilder();
        private readonly _fsrPass = new BuiltinFsrPassBuilder();
        private readonly _uiPass = new BuiltinUiPassBuilder();
        // Internal cached resources
        private readonly _clearColor = new Color(0, 0, 0, 1);
        private readonly _configs = new PipelineConfigs();
        private readonly _cameraConfigs = new CameraConfigs();
        private readonly _slots = new WeakMap<renderer.RenderWindow, Map<number | string, CameraTargets>>();
        private readonly _nextSlot = new Map<number, number>();
        private readonly _passTargets = new WeakMap<rendering.PipelinePassBuilder, WeakMap<renderer.scene.Camera, CameraTargets>>();
        // Materials
        private readonly _copyAndTonemapMaterial = new Material();

        // Internal States
        private _initialized = false; // TODO(zhouzhenglong): Make default effect asset loading earlier and remove this flag
        private _passBuilders: rendering.PipelinePassBuilder[] = [];

        private _setupPipelinePreview(
            camera: renderer.scene.Camera,
            cameraConfigs: CameraConfigs) {
            const isEditorView: boolean
                = camera.cameraUsage === CameraUsage.SCENE_VIEW
                || camera.cameraUsage === CameraUsage.PREVIEW;

            if (isEditorView) {
                const editorSettings = rendering.getEditorPipelineSettings() as PipelineSettings | null;
                if (editorSettings) {
                    cameraConfigs.settings = editorSettings;
                } else {
                    cameraConfigs.settings = defaultSettings;
                }
            } else {
                if (camera.pipelineSettings) {
                    cameraConfigs.settings = camera.pipelineSettings as PipelineSettings;
                } else {
                    cameraConfigs.settings = defaultSettings;
                }
            }
        }

        private _preparePipelinePasses(cameraConfigs: CameraConfigs): void {
            const passBuilders = this._passBuilders;
            passBuilders.length = 0;

            const settings = cameraConfigs.settings as PipelineSettings2;
            if (settings._passes) {
                for (const pass of settings._passes) {
                    passBuilders.push(pass);
                }
                assert(passBuilders.length === settings._passes.length);
            }

            passBuilders.push(this._forwardPass);

            if (settings.bloom.enabled) {
                passBuilders.push(this._bloomPass);
            }

            passBuilders.push(this._toneMappingPass);

            if (settings.fxaa.enabled) {
                passBuilders.push(this._fxaaPass);
            }

            if (settings.fsr.enabled) {
                passBuilders.push(this._fsrPass);
            }
            passBuilders.push(this._uiPass);
        }

        private _setupBuiltinCameraConfigs(
            ppl: rendering.BasicPipeline,
            camera: renderer.scene.Camera,
            pipelineConfigs: PipelineConfigs,
            cameraConfigs: CameraConfigs
        ) {
            const window = camera.window;
            const isMainGameWindow: boolean = camera.cameraUsage === CameraUsage.GAME && !!window.swapchain;
            const isGameView = isMainGameWindow || camera.cameraUsage === CameraUsage.GAME_VIEW;

            // Window
            cameraConfigs.isMainGameWindow = isMainGameWindow;
            cameraConfigs.renderWindowId = window.renderWindowId;

            // Camera
            cameraConfigs.colorName = window.colorName;
            cameraConfigs.depthStencilName = window.depthStencilName;

            // 叠加相机需要保留窗口底色。即使禁用缩放，完整管线的 HDR 合成也可能清掉底色。
            const clearsColor = forwardNeedClearColor(camera);
            const { settings } = cameraConfigs;
            const cameraScale = settings.enableShadingScale ? settings.shadingScale : 1.0;
            // 没有 DEFAULT 层的相机只在自身显式请求缩放且可安全合成时进入完整管线。
            cameraConfigs.enableFullPipeline = (camera.visibility & Layers.Enum.DEFAULT) !== 0
                || (!!camera.pipelineSettings && cameraScale !== 1.0 && clearsColor);
            cameraConfigs.enableProfiler = ppl.profiler && isGameView;
            cameraConfigs.remainingPasses = 0;

            // 运行时缩放优先于相机设置，但不能单独让 UI 相机切换管线。
            const runtimeScale = ppl.shadingScale;
            const scale = runtimeScale !== 1.0 ? runtimeScale : cameraScale;
            cameraConfigs.shadingScale = cameraConfigs.enableFullPipeline && clearsColor ? scale : 1.0;
            cameraConfigs.enableShadingScale = cameraConfigs.shadingScale !== 1.0;
            const id = window.renderWindowId;
            cameraConfigs.renderTargetId = id;
            if (cameraConfigs.enableShadingScale) {
                // 仅按本次构图的顺序分配。相机回调可能改变 window.cameras，手动相机也可能不在列表内。
                const slot = this._nextSlot.get(id) ?? 0;
                this._nextSlot.set(id, slot + 1);
                cameraConfigs.renderTargetId = `${id}_${slot}`;
            }

            cameraConfigs.nativeWidth = Math.max(Math.floor(window.width), 1);
            cameraConfigs.nativeHeight = Math.max(Math.floor(window.height), 1);

            cameraConfigs.width = cameraConfigs.enableShadingScale
                ? Math.max(Math.floor(cameraConfigs.nativeWidth * cameraConfigs.shadingScale), 1)
                : cameraConfigs.nativeWidth;
            cameraConfigs.height = cameraConfigs.enableShadingScale
                ? Math.max(Math.floor(cameraConfigs.nativeHeight * cameraConfigs.shadingScale), 1)
                : cameraConfigs.nativeHeight;

            // camera.viewport 已使用后端的 Y 轴方向，复制时无需额外翻转。
            setCameraViewport(cameraConfigs.viewport, camera, cameraConfigs.nativeWidth, cameraConfigs.nativeHeight);
            setCameraViewport(cameraConfigs.renderViewport, camera, cameraConfigs.width, cameraConfigs.height);
            const { viewport, nativeWidth, nativeHeight } = cameraConfigs;
            cameraConfigs.uvRect.set(viewport.width / nativeWidth, viewport.height / nativeHeight,
                viewport.left / nativeWidth, viewport.top / nativeHeight);

            // Radiance
            cameraConfigs.enableHDR = cameraConfigs.enableFullPipeline
                && pipelineConfigs.useFloatOutput;
            cameraConfigs.radianceFormat = cameraConfigs.enableHDR
                ? gfx.Format.RGBA16F : gfx.Format.RGBA8;

            // Tone Mapping
            cameraConfigs.copyAndTonemapMaterial = this._copyAndTonemapMaterial;

            // Depth
            cameraConfigs.enableStoreSceneDepth = false;
        }

        private _setupCameraConfigs(
            ppl: rendering.BasicPipeline,
            camera: renderer.scene.Camera,
            pipelineConfigs: PipelineConfigs,
            cameraConfigs: CameraConfigs
        ): void {
            this._setupPipelinePreview(camera, cameraConfigs);

            this._preparePipelinePasses(cameraConfigs);

            sortPipelinePassBuildersByConfigOrder(this._passBuilders);

            this._setupBuiltinCameraConfigs(ppl, camera, pipelineConfigs, cameraConfigs);

            for (const builder of this._passBuilders) {
                if (builder.configCamera) {
                    builder.configCamera(camera, pipelineConfigs, cameraConfigs);
                }
            }
        }

        // ----------------------------------------------------------------
        // Interface
        // ----------------------------------------------------------------
        windowResize(
            ppl: rendering.BasicPipeline,
            window: renderer.RenderWindow,
            _camera: renderer.scene.Camera,
            nativeWidth: number,
            nativeHeight: number,
        ): void {
            setupPipelineConfigs(ppl, this._configs);

            // 窗口只管理原生输出和阴影。相机附件在 setup 中按当前配置准备。
            const id = window.renderWindowId;
            ppl.addRenderWindow(window.colorName, Format.RGBA8, nativeWidth, nativeHeight, window, window.depthStencilName);
            ppl.addRenderTarget(`UiColor0_${id}`, Format.RGBA8, nativeWidth, nativeHeight);
            ppl.addRenderTarget(`UiColor1_${id}`, Format.RGBA8, nativeWidth, nativeHeight);
            this._forwardPass.setupShadowMaps(ppl, this._configs, window);
            this._slots.delete(window);
        }

        private _ensureCameraTargets(ppl: rendering.BasicPipeline, camera: renderer.scene.Camera): void {
            const window = camera.window;
            const configs = this._cameraConfigs;
            const { width, height, radianceFormat: format, renderTargetId: id } = configs;
            let slots = this._slots.get(window);
            if (!slots) {
                slots = new Map();
                this._slots.set(window, slots);
            }
            let targets = slots.get(id);
            if (!targets || targets.pipeline !== ppl || targets.width !== width || targets.height !== height || targets.format !== format) {
                const prefix = configs.enableShadingScale ? 'Scaled' : '';
                ppl.addDepthStencil(`${prefix}SceneDepth_${id}`, Format.DEPTH_STENCIL, width, height);
                ppl.addRenderTarget(`${prefix}Radiance0_${id}`, format, width, height);
                ppl.addRenderTarget(`${prefix}Radiance1_${id}`, format, width, height);
                ppl.addRenderTarget(`${prefix}LdrColor0_${id}`, Format.RGBA8, width, height);
                ppl.addRenderTarget(`${prefix}LdrColor1_${id}`, Format.RGBA8, width, height);
                targets = new CameraTargets(ppl, width, height, format);
                slots.set(id, targets);
            }
            configs.targets = targets;

            // 资源初始化沿用 configCamera 的顺序，后面的 Pass 可能依赖前面的附件。
            for (const builder of this._passBuilders) {
                if (!builder.windowResize) continue;
                let cameras = this._passTargets.get(builder);
                if (!cameras) {
                    cameras = new WeakMap();
                    this._passTargets.set(builder, cameras);
                }
                if (cameras.get(camera) !== targets) {
                    builder.windowResize(ppl, this._configs, configs, window, camera, configs.nativeWidth, configs.nativeHeight);
                    cameras.set(camera, targets);
                }
            }
        }

        setup(cameras: renderer.scene.Camera[], ppl: rendering.BasicPipeline): void {
            // TODO(zhouzhenglong): Make default effect asset loading earlier and remove _initMaterials
            if (this._initMaterials(ppl)) {
                return;
            }

            this._nextSlot.clear();
            // Render cameras
            // log(`==================== One Frame ====================`);
            for (const camera of cameras) {
                // Skip invalid camera
                if (!camera.scene || !camera.window) {
                    continue;
                }
                // Setup camera configs
                this._setupCameraConfigs(ppl, camera, this._configs, this._cameraConfigs);
                // log(`Setup camera: ${camera.node!.name}, window: ${camera.window.renderWindowId}, isFull: ${this._cameraConfigs.enableFullPipeline}, `
                //     + `size: ${camera.window.width}x${camera.window.height}`);

                if (this._cameraConfigs.enableFullPipeline) {
                    this._ensureCameraTargets(ppl, camera);
                }
                this._pipelineEvent.emit(PipelineEventType.RENDER_CAMERA_BEGIN, camera);

                // Build pipeline
                if (this._cameraConfigs.enableFullPipeline) {
                    this._buildForwardPipeline(ppl, camera, camera.scene, this._passBuilders);
                } else {
                    this._buildSimplePipeline(ppl, camera);
                }

                this._pipelineEvent.emit(PipelineEventType.RENDER_CAMERA_END, camera);
            }
        }
        // ----------------------------------------------------------------
        // Pipelines
        // ----------------------------------------------------------------
        private _buildSimplePipeline(
            ppl: rendering.BasicPipeline,
            camera: renderer.scene.Camera,
        ): void {
            const width = Math.max(Math.floor(camera.window.width), 1);
            const height = Math.max(Math.floor(camera.window.height), 1);
            const colorName = this._cameraConfigs.colorName;
            const depthStencilName = this._cameraConfigs.depthStencilName;

            const clearColor = camera.clearColor;  // Reduce C++/TS interop
            this._clearColor.x = clearColor.x;
            this._clearColor.y = clearColor.y;
            this._clearColor.z = clearColor.z;
            this._clearColor.w = clearColor.w;

            const pass = ppl.addRenderPass(width, height, 'default');

            // bind output render target
            if (forwardNeedClearColor(camera)) {
                pass.addRenderTarget(colorName, LoadOp.CLEAR, StoreOp.STORE, this._clearColor);
            } else {
                pass.addRenderTarget(colorName, LoadOp.LOAD, StoreOp.STORE);
            }

            // bind depth stencil buffer
            if (camera.clearFlag & ClearFlagBit.DEPTH_STENCIL) {
                pass.addDepthStencil(
                    depthStencilName,
                    LoadOp.CLEAR,
                    StoreOp.DISCARD,
                    camera.clearDepth,
                    camera.clearStencil,
                    camera.clearFlag & ClearFlagBit.DEPTH_STENCIL,
                );
            } else {
                pass.addDepthStencil(depthStencilName, LoadOp.LOAD, StoreOp.DISCARD);
            }

            pass.setViewport(this._cameraConfigs.viewport);

            // The opaque queue is used for Reflection probe preview
            pass.addQueue(QueueHint.OPAQUE)
                .addScene(camera, SceneFlags.OPAQUE);

            // The blend queue is used for UI and Gizmos
            let flags = SceneFlags.BLEND | SceneFlags.UI;
            if (this._cameraConfigs.enableProfiler) {
                flags |= SceneFlags.PROFILER;
                pass.showStatistics = true;
            }
            pass.addQueue(QueueHint.BLEND)
                .addScene(camera, flags);
        }

        private _buildForwardPipeline(
            ppl: rendering.BasicPipeline,
            camera: renderer.scene.Camera,
            scene: renderer.RenderScene,
            passBuilders: rendering.PipelinePassBuilder[],
        ): void {
            sortPipelinePassBuildersByRenderOrder(passBuilders);

            const context: PipelineContext = {
                colorName: '',
                depthStencilName: '',
            };

            let lastPass: rendering.BasicRenderPassBuilder | undefined = undefined;

            for (const builder of passBuilders) {
                if (builder.setup) {
                    lastPass = builder.setup(ppl, this._configs, this._cameraConfigs,
                        camera, context, lastPass);
                }
            }

            assert(this._cameraConfigs.remainingPasses === 0);
        }

        private _initMaterials(ppl: rendering.BasicPipeline): number {
            if (this._initialized) {
                return 0;
            }

            setupPipelineConfigs(ppl, this._configs);

            // When add new effect asset, please add its uuid to the dependentAssets in cc.config.json.
            this._copyAndTonemapMaterial._uuid = `builtin-pipeline-tone-mapping-material`;
            this._copyAndTonemapMaterial.initialize({ effectName: 'pipeline/post-process/tone-mapping' });

            if (this._copyAndTonemapMaterial.effectAsset) {
                this._initialized = true;
            }

            return this._initialized ? 0 : 1;
        }
    }

    rendering.setCustomPipeline('Builtin', new BuiltinPipelineBuilder());

} // if (rendering)
