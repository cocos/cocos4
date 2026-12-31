/****************************************************************************
 Copyright (c) 2020-2023 Xiamen Yaji Software Co., Ltd.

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
****************************************************************************/

#include "RenderPipeline.h"
#include <algorithm>
#include <cmath>
#if CC_USE_GEOMETRY_RENDERER
    #include "GeometryRenderer.h"
#endif
#if CC_USE_AR_MODULE
    #include "ar/ARModule.h"
    #include "core/scene-graph/Node.h"
#endif
#include "Enum.h"
#include "GlobalDescriptorSetManager.h"
#include "InstancedBuffer.h"
#include "PipelineSceneData.h"
#include "PipelineStateManager.h"
#include "PipelineUBO.h"
#include "RenderFlow.h"
#include "base/StringUtil.h"
#include "base/std/hash/hash.h"
#include "core/assets/EffectAsset.h"
#include "core/assets/Material.h"
#include "frame-graph/DevicePass.h"
#include "frame-graph/FrameGraph.h"
#include "frame-graph/PassNodeBuilder.h"
#include "frame-graph/Resource.h"
#include "gfx-base/GFXDevice.h"
#include "helper/Utils.h"
#if CC_USE_DEBUG_RENDERER
    #include "profiler/DebugRenderer.h"
#endif
#include "custom/NativeBuiltinUtils.h"
#include "scene/Camera.h"
#include "scene/Pass.h"
#include "scene/RenderWindow.h"
#include "scene/Skybox.h"

namespace cc {
namespace pipeline {

#if CC_USE_DEBUG_RENDERER
DebugRendererRenderCommand::DebugRendererRenderCommand(PipelineSceneData *sceneData)
: _sceneData(sceneData) {
}

void DebugRendererRenderCommand::beginRenderCommand(const RenderCommandContext &ctx) {
    renderDebugRenderer(ctx.renderPass, ctx.cmdBuff, _sceneData, ctx.camera);
}

void DebugRendererRenderCommand::endRenderCommand(const RenderCommandContext & /*ctx*/) {
}
#endif

#if CC_USE_GEOMETRY_RENDERER
GeometryRendererRenderCommand::GeometryRendererRenderCommand(PipelineSceneData *sceneData)
: _sceneData(sceneData) {
}

void GeometryRendererRenderCommand::beginRenderCommand(const RenderCommandContext &ctx) {
    if (ctx.camera && ctx.camera->getGeometryRenderer()) {
        ctx.camera->getGeometryRenderer()->render(ctx.renderPass, ctx.cmdBuff, _sceneData);
    }
}

void GeometryRendererRenderCommand::endRenderCommand(const RenderCommandContext & /*ctx*/) {
}
#endif

framegraph::StringHandle RenderPipeline::fgStrHandleOutDepthTexture = framegraph::FrameGraph::stringToHandle("depthTexture");
framegraph::StringHandle RenderPipeline::fgStrHandleOutColorTexture = framegraph::FrameGraph::stringToHandle("outputTexture");
framegraph::StringHandle RenderPipeline::fgStrHandlePostprocessPass = framegraph::FrameGraph::stringToHandle("pipelinePostPass");
framegraph::StringHandle RenderPipeline::fgStrHandleBloomOutTexture = framegraph::FrameGraph::stringToHandle("combineTex");

RenderPipeline *RenderPipeline::instance = nullptr;

RenderPipeline *RenderPipeline::getInstance() {
    return RenderPipeline::instance;
}

RenderPipeline::RenderPipeline()
: _device(gfx::Device::getInstance()) {
    RenderPipeline::instance = this;

    _globalDSManager = ccnew GlobalDSManager();
    _pipelineUBO = ccnew PipelineUBO();
}

RenderPipeline::~RenderPipeline() {
    RenderPipeline::instance = nullptr;
}

bool RenderPipeline::initialize(const RenderPipelineInfo &info) {
    _flows = info.flows;
    _tag = info.tag;
    return true;
}

bool RenderPipeline::isEnvmapEnabled() const {
    return _pipelineSceneData->getSkybox()->isUseIBL();
}

bool RenderPipeline::activate(gfx::Swapchain * /*swapchain*/) {
    _globalDSManager->activate(_device);
    _descriptorSet = _globalDSManager->getGlobalDescriptorSet();
    _pipelineUBO->activate(_device, this);
    _pipelineSceneData->activate(_device);
#if CC_USE_DEBUG_RENDERER
    CC_DEBUG_RENDERER->activate(_device);
    addRenderCommand(cc::pipeline::DEBUG_RENDERER_COMMAND, std::make_shared<DebugRendererRenderCommand>(getPipelineSceneData()));
#endif
#if CC_USE_GEOMETRY_RENDERER
    addRenderCommand(cc::pipeline::GEOMETRY_RENDERER_COMMAND, std::make_shared<GeometryRendererRenderCommand>(getPipelineSceneData()));
#endif

    // generate macros here rather than construct func because _clusterEnabled
    // switch may be changed in root.ts setRenderPipeline() function which is after
    // pipeline construct.
    generateConstantMacros();

    for (auto const &flow : _flows) {
        flow->activate(this);
    }

    return true;
}

void RenderPipeline::render(const ccstd::vector<scene::Camera *> &cameras) {
    for (auto const &flow : _flows) {
        for (auto *camera : cameras) {
            flow->render(camera);
        }
    }

    RenderPipeline::framegraphGC();
}

void RenderPipeline::onGlobalPipelineStateChanged() {
    // do nothing
}

void RenderPipeline::addRenderCommand(const ccstd::string &name, std::shared_ptr<RenderCommand> ptr) {
    _renderCommands[name] = std::move(ptr);
}

RenderCommand *RenderPipeline::getRenderCommand(const ccstd::string &name) const {
    const auto iter = _renderCommands.find(name);
    return iter == _renderCommands.end() ? nullptr : iter->second.get();
}

void RenderPipeline::destroyQuadInputAssembler() {
    CC_SAFE_DESTROY_AND_DELETE(_quadIB);

    for (auto *node : _quadVB) {
        CC_SAFE_DESTROY_AND_DELETE(node);
    }

    for (auto node : _quadIA) {
        CC_SAFE_DESTROY_AND_DELETE(node.second);
    }
    _quadVB.clear();
    _quadIA.clear();
}

#if CC_USE_GEOMETRY_RENDERER
void RenderPipeline::updateGeometryRenderer(const ccstd::vector<scene::Camera *> &cameras) {
    if (_geometryRenderer) {
        return;
    }

    // Query the first camera rendering to swapchain.
    for (const auto *camera : cameras) {
        if (camera && camera->getWindow() && camera->getWindow()->getSwapchain()) {
            const_cast<scene::Camera *>(camera)->initGeometryRenderer();
            _geometryRenderer = camera->getGeometryRenderer();
            return;
        }
    }
}
#endif

bool RenderPipeline::destroy() {
    for (auto const &flow : _flows) {
        CC_SAFE_DESTROY(flow);
    }
    _flows.clear();

#if CC_USE_GEOMETRY_RENDERER
    _geometryRenderer = nullptr;
#endif
    _cameraCopyCount = 0;
    trimCameraCopyMaterials();
    _descriptorSet = nullptr;
    CC_SAFE_DESTROY_AND_DELETE(_globalDSManager);
    CC_SAFE_DESTROY_AND_DELETE(_pipelineUBO);
    CC_SAFE_DESTROY_NULL(_pipelineSceneData);
#if CC_USE_DEBUG_RENDERER
    CC_DEBUG_RENDERER->destroy();
#endif

    for (auto *const queryPool : _queryPools) {
        queryPool->destroy();
    }
    _queryPools.clear();

    for (auto *const cmdBuffer : _commandBuffers) {
        cmdBuffer->destroy();
    }
    _commandBuffers.clear();

    PipelineStateManager::destroyAll();
    framegraph::FrameGraph::gc(0);

    return Super::destroy();
}

gfx::Color RenderPipeline::getClearcolor(scene::Camera *camera) const {
    auto *const sceneData = getPipelineSceneData();
    gfx::Color clearColor{0.0F, 0.0F, 0.0F, 1.0F};
    if (static_cast<uint32_t>(camera->getClearFlag()) & static_cast<uint32_t>(gfx::ClearFlagBit::COLOR)) {
        clearColor = camera->getClearColor();
    }

    clearColor.w = 0.F;
    return clearColor;
}

void RenderPipeline::updateQuadVertexData(const Vec4 &viewport, gfx::Buffer *buffer) {
    float vbData[16] = {0.F};
    genQuadVertexData(viewport, vbData);
    buffer->update(vbData, sizeof(vbData));
}

gfx::InputAssembler *RenderPipeline::getIAByRenderArea(const gfx::Rect &renderArea) {
    auto bufferWidth{static_cast<float>(_width)};
    auto bufferHeight{static_cast<float>(_height)};
    Vec4 viewport{
        static_cast<float>(renderArea.x) / bufferWidth,
        static_cast<float>(renderArea.y) / bufferHeight,
        static_cast<float>(renderArea.width) / bufferWidth,
        static_cast<float>(renderArea.height) / bufferHeight,
    };

    const auto iter = _quadIA.find(viewport);
    if (iter != _quadIA.end()) {
        return iter->second;
    }

    gfx::Buffer *vb = nullptr;
    gfx::InputAssembler *ia = nullptr;
    if (!_quadIB || !createQuadInputAssembler(_quadIB, &vb, &ia)) {
        CC_SAFE_DESTROY_AND_DELETE(vb);
        return nullptr;
    }
    _quadVB.push_back(vb);
    _quadIA[viewport] = ia;

    updateQuadVertexData(viewport, vb);

    return ia;
}

bool RenderPipeline::createQuadInputAssembler(gfx::Buffer *quadIB, gfx::Buffer **quadVB, gfx::InputAssembler **quadIA) {
    // step 1 create vertex buffer
    uint32_t vbStride = sizeof(float) * 4;
    uint32_t vbSize = vbStride * 4;

    if (*quadVB == nullptr) {
        *quadVB = _device->createBuffer({gfx::BufferUsageBit::VERTEX | gfx::BufferUsageBit::TRANSFER_DST,
                                         gfx::MemoryUsageBit::DEVICE, vbSize, vbStride});
    }

    if (!*quadVB) return false;

    // step 2 create input assembler
    gfx::InputAssemblerInfo info;
    info.attributes.push_back({"a_position", gfx::Format::RG32F});
    info.attributes.push_back({"a_texCoord", gfx::Format::RG32F});
    info.vertexBuffers.push_back(*quadVB);
    info.indexBuffer = quadIB;
    *quadIA = _device->createInputAssembler(info);
    return (*quadIA) != nullptr;
}

void RenderPipeline::ensureEnoughSize(const ccstd::vector<scene::Camera *> &cameras) {
    for (auto *camera : cameras) {
        _width = std::max(camera->getWindow()->getWidth(), _width);
        _height = std::max(camera->getWindow()->getHeight(), _height);
    }
}

gfx::Viewport RenderPipeline::getViewport(scene::Camera *camera) {
    auto scale{_pipelineSceneData->getShadingScale()};
    const gfx::Rect &rect = getRenderArea(camera);
    return {
        static_cast<int>(static_cast<float>(rect.x) * scale),
        static_cast<int>(static_cast<float>(rect.y) * scale),
        static_cast<uint32_t>(static_cast<float>(rect.width) * scale),
        static_cast<uint32_t>(static_cast<float>(rect.height) * scale)};
}

gfx::Rect RenderPipeline::getScissor(scene::Camera *camera) {
    auto scale{_pipelineSceneData->getShadingScale()};
    const gfx::Rect &rect = getRenderArea(camera);
    return {
        static_cast<int>(static_cast<float>(rect.x) * scale),
        static_cast<int>(static_cast<float>(rect.y) * scale),
        static_cast<uint32_t>(static_cast<float>(rect.width) * scale),
        static_cast<uint32_t>(static_cast<float>(rect.height) * scale)};
}

gfx::Rect RenderPipeline::getRenderArea(scene::Camera *camera) {
    float w{static_cast<float>(camera->getWindow()->getWidth())};
    float h{static_cast<float>(camera->getWindow()->getHeight())};

    const auto &vp = camera->getViewport();
    return {
        static_cast<int32_t>(vp.x * w),
        static_cast<int32_t>(vp.y * h),
        static_cast<uint32_t>(vp.z * w),
        static_cast<uint32_t>(vp.w * h),
    };
}

namespace {
gfx::Rect getOutputViewport(const scene::Camera *camera) {
    const auto &vp = camera->getViewport();
    const auto w = static_cast<float>(camera->getWindow()->getWidth());
    const auto h = static_cast<float>(camera->getWindow()->getHeight());
    gfx::Rect dst;
    dst.x = static_cast<int32_t>(std::round(vp.x * w));
    dst.y = static_cast<int32_t>(std::round(vp.y * h));
    dst.width = static_cast<uint32_t>(std::round((vp.x + vp.z) * w) - static_cast<float>(dst.x));
    dst.height = static_cast<uint32_t>(std::round((vp.y + vp.w) * h) - static_cast<float>(dst.y));
    return dst;
}

RenderPipeline::CameraScale requestedCameraScale(const scene::Camera *camera, float scale) {
    if (!(scale > 0.F && scale < 1.F)) {
        return {};
    }
#if CC_USE_AR_MODULE
    // ARStage supplies a background that ForwardStage must load at its original size.
    auto *const arModule = cc::ar::ARModule::get();
    if (arModule && arModule->getAPIState() >= 0 && camera->getNode() && arModule->getCameraId() == camera->getNode()->getUuid()) {
        return {};
    }
#endif
    const auto clear = static_cast<gfx::ClearFlagBit>(camera->getClearFlag());
    const auto colorMask = gfx::ClearFlagBit::COLOR | static_cast<gfx::ClearFlagBit>(skyboxFlag);
    const auto &vp = camera->getViewport();
    if ((clear & colorMask) == gfx::ClearFlagBit::NONE ||
        (clear & gfx::ClearFlagBit::DEPTH_STENCIL) != gfx::ClearFlagBit::DEPTH_STENCIL ||
        vp.z <= 0.F || vp.w <= 0.F) {
        return {};
    }
    RenderPipeline::CameraScale result;
    result.destination = getOutputViewport(camera);
    const auto &dst = result.destination;
    if (dst.width == 0 || dst.height == 0) return {};
    result.factor = scale;
    result.area.width = std::max(1U, static_cast<uint32_t>(static_cast<float>(dst.width) * scale));
    result.area.height = std::max(1U, static_cast<uint32_t>(static_cast<float>(dst.height) * scale));
    return result;
}
} // namespace

const RenderPipeline::CameraScale &RenderPipeline::getCameraScale(const scene::Camera *camera) const {
    static const CameraScale DIRECT{};
    const auto it = _cameraScales.find(camera);
    return it != _cameraScales.end() ? it->second : DIRECT;
}

bool RenderPipeline::prepareCameraCopy(CameraScale &scale) {
    if (!_width || !_height || !_quadIB || !_globalDSManager->getLinearSampler()) return false;
    auto *ia = getIAByRenderArea({0, 0, _width, _height});
    if (!ia) return false;
    if (_cameraCopyCount == _cameraCopyMaterials.size()) {
        IMaterialInfo info;
        info.effectAsset = EffectAsset::get("pipeline/legacy-camera-copy");
        if (!info.effectAsset) return false;
        IntrusivePtr<Material> material = ccnew Material();
        material->initialize(info);
        _cameraCopyMaterials.emplace_back(std::move(material));
    }
    const auto &passes = _cameraCopyMaterials[_cameraCopyCount]->getPasses();
    if (!passes || passes->empty()) return false;
    auto *pass = passes->front().get();
    if (!pass || !pass->getDescriptorSet()) return false;
    auto *shader = pass->getShaderVariant();
    if (!shader) return false;
    scale.ia = ia;
    scale.pass = pass;
    scale.shader = shader;
    ++_cameraCopyCount;
    return true;
}

void RenderPipeline::prepareCameraScales(const ccstd::vector<scene::Camera *> &cameras, bool resolveShadingScale) {
    // Decide once, before uploading UBOs. A failed copy must never strand an offscreen image.
    _cameraScales.clear();
    _cameraCopyCount = 0;
    const auto prepare = [this](scene::Camera *camera, float factor) {
        auto scale = requestedCameraScale(camera, factor);
        if (!scale.hasOutputViewport()) return false;
        auto *window = camera->getWindow();
        if (!window->getSwapchain()) {
            const auto &colors = window->getFramebuffer()->getColorTextures();
            if (colors.empty() || !colors.front()) return false;
            scale.format = colors.front()->getFormat();
            const auto required = gfx::FormatFeatureBit::SAMPLED_TEXTURE | gfx::FormatFeatureBit::LINEAR_FILTER;
            if (!hasAllFlags(_device->getFormatFeatures(scale.format), required)) return false;
        }
        if (prepareCameraCopy(scale)) {
            _cameraScales.emplace(camera, scale);
            return true;
        }
        if (!_warnedCameraScale) {
            CC_LOG_WARNING("Legacy camera copy unavailable. Rendering directly to the original target.");
            _warnedCameraScale = true;
        }
        return false;
    };
    const float runtime = getShadingScale();
    for (auto *camera : cameras) {
        const float requested = camera->getScreenScale();
        if (requested > 0.F && requested < 1.F) {
            prepare(camera, runtime == 1.F ? requested : runtime);
        }
    }
    // Forward needs a viewport-local upscale even if no camera opted into screenScale.
    // Deferred already resolves its own shading scale in the post-process stage.
    const bool resolveRuntime = resolveShadingScale && runtime > 0.F && runtime < 1.F;
    if (!resolveRuntime && _cameraScales.empty()) return;
    for (auto *camera : cameras) {
        if (_cameraScales.count(camera)) continue;
        const bool needsOutput = resolveRuntime || std::any_of(_cameraScales.begin(), _cameraScales.end(), [camera](const auto &item) {
            return item.first->getWindow() == camera->getWindow();
        });
        if (!needsOutput) continue;
        if (runtime != 1.F && camera->getScreenScale() == 1.F &&
            (camera->getVisibility() & static_cast<uint32_t>(LayerList::DEFAULT)) && prepare(camera, runtime)) {
            continue;
        }
        // Keep overlays and cameras without a usable copy pass at their full output size.
        auto &direct = _cameraScales[camera];
        direct.area = direct.destination = getOutputViewport(camera);
    }
}

gfx::TextureInfo RenderPipeline::CameraScale::colorTarget(const scene::Camera *camera, float shadingScale, gfx::Format defaultFormat) const {
    using Usage = gfx::TextureUsageBit;
    if (enabled()) return {gfx::TextureType::TEX2D, Usage::COLOR_ATTACHMENT | Usage::SAMPLED, format, area.width, area.height};

    // Direct overlays and split-screen neighbors share the full-size output.
    const float scale = hasOutputViewport() ? 1.F : shadingScale;
    auto usage = Usage::COLOR_ATTACHMENT;
    if (scale != 1.F) usage |= Usage::TRANSFER_SRC;
    return {gfx::TextureType::TEX2D, usage, defaultFormat,
            static_cast<uint32_t>(static_cast<float>(camera->getWindow()->getWidth()) * scale),
            static_cast<uint32_t>(static_cast<float>(camera->getWindow()->getHeight()) * scale)};
}

void RenderPipeline::CameraScale::configureColor(framegraph::RenderTargetAttachment::Descriptor &color, const scene::Camera *camera) const {
    if (!hasOutputViewport()) return;
    auto *window = camera->getWindow();
    color.syncExternalAccess = true;
    color.beginAccesses = enabled() ? gfx::AccessFlagBit::NONE : gfx::AccessFlagBit::COLOR_ATTACHMENT_WRITE;
    color.endAccesses = enabled() || !window->getSwapchain() ? gfx::AccessFlagBit::FRAGMENT_SHADER_READ_TEXTURE
                                                             : gfx::AccessFlagBit::COLOR_ATTACHMENT_WRITE;
    // A partial SKYBOX draw must preserve the other camera's pixels.
    if (!enabled() && color.loadOp == gfx::LoadOp::DISCARD && !coversTarget(window->getWidth(), window->getHeight())) {
        color.loadOp = gfx::LoadOp::LOAD;
    }
}

void RenderPipeline::presentCamera(scene::Camera *camera, framegraph::StringHandle input, const CameraScale &scale, bool move) {
    auto *target = camera->getWindow()->getFramebuffer()->getColorTextures()[0];
    if (!scale.enabled()) {
        _fg.presentFromBlackboard(input, target, move);
        return;
    }

    auto *ia = scale.ia;
    auto *pass = scale.pass;
    auto *shader = scale.shader;
    const auto offset = _pipelineUBO->getCurrentCameraUBOOffset();
    static const auto COPY_PASS = framegraph::FrameGraph::stringToHandle("CameraScalePass");
    static const auto COPY_OUTPUT = framegraph::FrameGraph::stringToHandle("CameraScaleOutput");
    struct CopyData {
        framegraph::TextureHandle source;
    };
    _fg.addPass<CopyData>(
        static_cast<uint32_t>(CommonInsertPoint::DIP_POSTPROCESS) + 1, COPY_PASS,
        [&](framegraph::PassNodeBuilder &builder, CopyData &data) {
            data.source = builder.read(framegraph::TextureHandle(builder.readFromBlackboard(input)));
            gfx::TextureInfo info{gfx::TextureType::TEX2D, gfx::TextureUsageBit::COLOR_ATTACHMENT,
                                  target->getFormat(), target->getWidth(), target->getHeight()};
            framegraph::RenderTargetAttachment::Descriptor color;
            color.usage = framegraph::RenderTargetAttachment::Usage::COLOR;
            const auto &dst = scale.destination;
            color.loadOp = scale.coversTarget(info.width, info.height) ? gfx::LoadOp::DISCARD : gfx::LoadOp::LOAD;
            color.syncExternalAccess = true;
            color.beginAccesses = gfx::AccessFlagBit::COLOR_ATTACHMENT_WRITE;
            color.endAccesses = camera->getWindow()->getSwapchain() ? gfx::AccessFlagBit::COLOR_ATTACHMENT_WRITE
                                                                    : gfx::AccessFlagBit::FRAGMENT_SHADER_READ_TEXTURE;
            builder.writeToBlackboard(COPY_OUTPUT, builder.write(builder.create(COPY_OUTPUT, info), color));
            builder.setViewport(dst);
        },
        [this, offset, pass, shader, ia, camera](const CopyData &data, const framegraph::DevicePassResourceTable &table) {
            auto *set = pass->getDescriptorSet();
            set->bindTexture(0, table.getRead(data.source));
            set->bindSampler(0, _globalDSManager->getLinearSampler());
            set->update();
            auto *cmd = _commandBuffers[0];
            auto *pso = PipelineStateManager::getOrCreatePipelineState(pass, shader, ia, table.getRenderPass());
            if (!pso) return;
            cmd->bindPipelineState(pso);
            cmd->bindDescriptorSet(globalSet, _descriptorSet, 1, &offset);
            cmd->bindDescriptorSet(materialSet, set);
            cmd->bindInputAssembler(ia);
            cmd->draw(ia);
            renderProfiler(table.getRenderPass(), cmd, getProfiler(), camera);
        });
    _fg.presentFromBlackboard(COPY_OUTPUT, target, true);
}

float RenderPipeline::getShadingScale() const {
    return _pipelineSceneData->getShadingScale();
}

void RenderPipeline::setShadingScale(float scale) {
    _pipelineSceneData->setShadingScale(scale);
}

void RenderPipeline::genQuadVertexData(const Vec4 &viewport, float vbData[16]) {
    render::setupQuadVertexBuffer(*_device, viewport, vbData);
}

void RenderPipeline::generateConstantMacros() {
    _constantMacros = StringUtil::format(
        R"(
#define CC_DEVICE_SUPPORT_FLOAT_TEXTURE %d
#define CC_ENABLE_CLUSTERED_LIGHT_CULLING %d
#define CC_DEVICE_MAX_VERTEX_UNIFORM_VECTORS %d
#define CC_DEVICE_MAX_FRAGMENT_UNIFORM_VECTORS %d
#define CC_DEVICE_CAN_BENEFIT_FROM_INPUT_ATTACHMENT %d
#define CC_PLATFORM_ANDROID_AND_WEBGL 0
#define CC_ENABLE_WEBGL_HIGHP_STRUCT_VALUES 0
#define CC_JOINT_UNIFORM_CAPACITY %d
        )",
        hasAnyFlags(_device->getFormatFeatures(gfx::Format::RGBA32F), gfx::FormatFeature::RENDER_TARGET | gfx::FormatFeature::SAMPLED_TEXTURE),
        _clusterEnabled ? 1 : 0,
        _device->getCapabilities().maxVertexUniformVectors,
        _device->getCapabilities().maxFragmentUniformVectors,
        _device->hasFeature(gfx::Feature::INPUT_ATTACHMENT_BENEFIT),
        SkinningJointCapacity::jointUniformCapacity);
}

gfx::DescriptorSetLayout *RenderPipeline::getDescriptorSetLayout() const { return _globalDSManager->getDescriptorSetLayout(); }

RenderStage *RenderPipeline::getRenderstageByName(const ccstd::string &name) const {
    for (auto const &flow : _flows) {
        auto *val = flow->getRenderstageByName(name);
        if (val) {
            return val;
        }
    }
    return nullptr;
}

bool RenderPipeline::isOccluded(const scene::Camera *camera, const scene::SubModel *subModel) {
    auto *model = subModel->getOwner();
    auto *worldBound = model->getWorldBounds();

    // assume visible if there is no worldBound.
    if (!worldBound) {
        return false;
    }

    // assume visible if camera is inside of worldBound.
    if (worldBound->contain(camera->getPosition())) {
        return false;
    }

    // assume visible if no query in the last frame.
    uint32_t id = subModel->getId();
    if (!_queryPools[0]->hasResult(id)) {
        return false;
    }

    // check query results.
    return _queryPools[0]->getResult(id) == 0;
}

void RenderPipeline::trimCameraCopyMaterials() {
    _cameraScales.clear();
    while (_cameraCopyMaterials.size() > _cameraCopyCount) {
        _cameraCopyMaterials.back()->destroy();
        _cameraCopyMaterials.pop_back();
    }
    _cameraCopyCount = 0;
}

void RenderPipeline::framegraphGC() {
    trimCameraCopyMaterials();
    static uint64_t frameCount{0U};
    static constexpr uint32_t INTERVAL_IN_SECONDS = 30;
    if (++frameCount % (INTERVAL_IN_SECONDS * 60) == 0) {
        framegraph::FrameGraph::gc(INTERVAL_IN_SECONDS * 60);
    }
}

} // namespace pipeline
} // namespace cc
