/****************************************************************************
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
****************************************************************************/

#include "cocos/renderer/pipeline/custom/NativeBuiltinUtils.h"
#include "cocos/renderer/pipeline/custom/NativePipelineTypes.h"
#include "cocos/renderer/pipeline/custom/NativeRenderGraphUtils.h"
#include "cocos/renderer/pipeline/custom/NativeUtils.h"
#include "cocos/renderer/pipeline/custom/RenderGraphTypes.h"
#include "cocos/renderer/pipeline/custom/details/GslUtils.h"
#include "cocos/scene/DirectionalLight.h"
#include "cocos/scene/RenderScene.h"
#include "cocos/scene/SpotLight.h"

namespace cc {

namespace render {

ccstd::string NativeRenderNode::getName() const {
    return std::string(renderGraph->getName(nodeID));
}

void NativeRenderNode::setName(const ccstd::string &name) { // NOLINT(readability-make-member-function-const)
    renderGraph->getName(nodeID) = std::string_view{name};
}

void NativeRenderNode::setCustomBehavior(const ccstd::string &name) { // NOLINT(readability-make-member-function-const)
    renderGraph->getData(nodeID).custom = std::string_view{name};
}

RenderGraph::vertex_descriptor RenderGraph::getPassID(vertex_descriptor nodeID) const {
    CC_EXPECTS(nodeID != null_vertex());
    for (auto parentID = get_parent(nodeID); parentID != null_vertex(); parentID = get_parent(parentID)) {
        nodeID = parentID;
    }
    CC_ENSURES(nodeID != null_vertex());
    return nodeID;
}

namespace {

template <class Tag>
void addRenderTargetImpl(
    RenderGraph &graph,
    RenderGraph::vertex_descriptor passID,
    std::string_view name,
    std::string_view slotName,
    AccessType accessType,
    gfx::LoadOp loadOp,
    gfx::StoreOp storeOp,
    const gfx::Color &color) {
    auto &pass = graph.value(Tag{}, passID);
    auto iter = pass.rasterViews.find(name);
    if (iter != pass.rasterViews.end()) {
        // no overwrite
        return;
    }
    auto slotID = static_cast<uint32_t>(pass.rasterViews.size());
    auto res = pass.rasterViews.emplace(
        std::piecewise_construct,
        std::forward_as_tuple(name),
        std::forward_as_tuple(
            ccstd::pmr::string(slotName, graph.get_allocator()),
            accessType,
            AttachmentType::RENDER_TARGET,
            loadOp,
            storeOp,
            gfx::ClearFlagBit::COLOR,
            color,
            gfx::ShaderStageFlagBit::NONE));
    CC_ENSURES(res.second);
    res.first->second.slotID = slotID;
}

template <class Tag>
void addDepthStencilImpl(
    RenderGraph &graph,
    RenderGraph::vertex_descriptor passID,
    std::string_view name,
    std::string_view slotName,
    AccessType accessType,
    gfx::LoadOp loadOp,
    gfx::StoreOp storeOp,
    gfx::ClearFlagBit clearFlags,
    float depth,
    uint8_t stencil) {
    auto &pass = graph.value(Tag{}, passID);
    auto iter = pass.rasterViews.find(name);
    if (iter != pass.rasterViews.end()) {
        // no overwrite
        return;
    }
    auto slotID = static_cast<uint32_t>(pass.rasterViews.size());
    auto res = pass.rasterViews.emplace(
        std::piecewise_construct,
        std::forward_as_tuple(name),
        std::forward_as_tuple(
            ccstd::pmr::string(slotName, graph.get_allocator()),
            accessType,
            AttachmentType::DEPTH_STENCIL,
            loadOp,
            storeOp,
            clearFlags,
            gfx::Color{depth, static_cast<float>(stencil), 0, 0},
            gfx::ShaderStageFlagBit::NONE));
    CC_ENSURES(res.second);
    res.first->second.slotID = slotID;
}

} // namespace

void NativeRenderPassBuilder::addRenderTarget(
    const ccstd::string &name,
    gfx::LoadOp loadOp,
    gfx::StoreOp storeOp,
    const gfx::Color &color) {
    addRenderTargetImpl<RasterPass_>(
        *renderGraph,
        nodeID,
        name,
        "",
        AccessType::WRITE,
        loadOp,
        storeOp,
        color);
}

void NativeRenderPassBuilder::addDepthStencil(
    const ccstd::string &name,
    gfx::LoadOp loadOp,
    gfx::StoreOp storeOp,
    float depth,
    uint8_t stencil,
    gfx::ClearFlagBit clearFlags) {
    addDepthStencilImpl<RasterPass_>(
        *renderGraph,
        nodeID,
        name,
        "",
        AccessType::WRITE,
        loadOp,
        storeOp,
        clearFlags,
        depth,
        stencil);
}

// NOLINTNEXTLINE(bugprone-easily-swappable-parameters)
void NativeRenderPassBuilder::addTexture(
    const ccstd::string &name, const ccstd::string &slotName,
    gfx::Sampler *sampler, uint32_t plane) {
    addPassComputeViewImpl(
        RasterPass_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{
            ccstd::pmr::string(slotName, renderGraph->get_allocator()),
            AccessType::READ,
            plane,
            gfx::ClearFlagBit::NONE,
            ClearValueType::NONE,
            ClearValue{},
            gfx::ShaderStageFlagBit::NONE,
            renderGraph->get_allocator()});
    if (sampler) {
        auto iter = layoutGraph->attributeIndex.find(std::string_view{slotName});
        if (iter != layoutGraph->attributeIndex.end()) {
            auto &data = renderGraph->getData(nodeID);
            data.samplers[iter->second.value] = sampler;
        }
    }
}

void NativeRenderPassBuilder::addStorageBuffer(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addPassComputeViewImpl(
        RasterPass_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{
            std::allocator_arg,
            renderGraph->get_allocator(),
            ccstd::pmr::string(slotName, renderGraph->get_allocator()),
            accessType});
}

void NativeRenderPassBuilder::addStorageImage(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addPassComputeViewImpl(
        RasterPass_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{
            std::allocator_arg,
            renderGraph->get_allocator(),
            ccstd::pmr::string(slotName, renderGraph->get_allocator()), accessType});
}

void NativeRenderPassBuilder::addMaterialTexture(
    const ccstd::string &resourceName, gfx::ShaderStageFlagBit flags) {
    auto &pass = renderGraph->value(RasterPass_{}, nodeID);
    pass.textures.emplace(resourceName, flags);
}

void NativeRenderPassBuilder::setCustomShaderStages(
    const ccstd::string &name, gfx::ShaderStageFlagBit stageFlags) {
    auto &pass = renderGraph->value(RasterPass_{}, nodeID);
    {
        auto iter = pass.rasterViews.find(std::string_view{name});
        if (iter != pass.rasterViews.end()) {
            auto &view = iter->second;
            view.shaderStageFlags = stageFlags;
        }
    }
    {
        auto iter = pass.computeViews.find(std::string_view{name});
        if (iter != pass.computeViews.end()) {
            for (auto &view : iter->second) {
                view.shaderStageFlags = stageFlags;
            }
        }
    }
}

bool NativeRenderPassBuilder::getShowStatistics() const {
    const auto &pass = renderGraph->value(RasterPass_{}, nodeID);
    return pass.showStatistics;
}

void NativeRenderPassBuilder::setShowStatistics(bool enable) {
    auto &pass = renderGraph->value(RasterPass_{}, nodeID);
    pass.showStatistics = enable;
}

namespace {

uint32_t getSlotID(RasterPass &pass, std::string_view name, AttachmentType type) {
    if (type == AttachmentType::DEPTH_STENCIL) {
        return 0xFF;
    }

    const auto newID = static_cast<uint32_t>(pass.attachmentIndexMap.size());
    auto iter = pass.attachmentIndexMap.find(name);
    return iter != pass.attachmentIndexMap.end() ? iter->second : pass.attachmentIndexMap.emplace(name, newID).first->second;
}

template <class Tag>
void addRasterViewImpl(
    std::string_view name,
    std::string_view slotName,
    std::string_view slotName1,
    AccessType accessType,
    AttachmentType attachmentType,
    gfx::LoadOp loadOp,
    gfx::StoreOp storeOp,
    gfx::ClearFlagBit clearFlags,
    gfx::Color clearColor,
    RenderGraph::vertex_descriptor subpassID,
    RenderGraph &renderGraph) {
    CC_EXPECTS(!name.empty());
    auto &subpass = renderGraph.value(Tag{}, subpassID);
    const auto passID = renderGraph.get_parent(subpassID);
    CC_EXPECTS(passID != RenderGraph::null_vertex());
    CC_EXPECTS(renderGraph.holds<RasterPass_>(passID));
    auto &pass = renderGraph.value(RasterPass_{}, passID);
    CC_EXPECTS(subpass.subpassID < pass.subpassGraph.num_vertices());
    auto &subpassData = pass.subpassGraph.getSubpass(subpass.subpassID);
    const auto slotID = static_cast<uint32_t>(subpass.rasterViews.size());
    CC_EXPECTS(subpass.rasterViews.size() == subpassData.rasterViews.size());
    auto nameIter = subpassData.rasterViews.find(name);

    if (nameIter != subpassData.rasterViews.end()) {
        auto iter = subpass.rasterViews.find(name);
        CC_EXPECTS(iter != subpass.rasterViews.end());
        auto &view = iter->second;
        if (!defaultAttachment(slotName)) {
            nameIter->second.slotName = slotName;
            view.slotName = slotName;
        }
        if (!defaultAttachment(slotName1)) {
            nameIter->second.slotName1 = slotName1;
            view.slotName1 = slotName1;
        }
        return;
    }

    {
        auto res = subpassData.rasterViews.emplace(
            std::piecewise_construct,
            std::forward_as_tuple(name),
            std::forward_as_tuple(
                ccstd::pmr::string(slotName, subpassData.get_allocator()),
                ccstd::pmr::string(slotName1, subpassData.get_allocator()),
                accessType,
                attachmentType,
                loadOp,
                storeOp,
                clearFlags,
                clearColor,
                gfx::ShaderStageFlagBit::NONE));
        CC_ENSURES(res.second);
        res.first->second.slotID = slotID;
    }
    {
        auto res = subpass.rasterViews.emplace(
            std::piecewise_construct,
            std::forward_as_tuple(name),
            std::forward_as_tuple(
                ccstd::pmr::string(slotName, subpassData.get_allocator()),
                ccstd::pmr::string(slotName1, subpassData.get_allocator()),
                accessType,
                attachmentType,
                loadOp,
                storeOp,
                clearFlags,
                clearColor,
                gfx::ShaderStageFlagBit::NONE));
        CC_ENSURES(res.second);
        res.first->second.slotID = slotID;

        auto iter = subpassData.rasterViews.find(name);
        CC_EXPECTS(iter != subpassData.rasterViews.end());
        const auto &view = iter->second;
        pass.rasterViews.emplace(name, view);
    }
    CC_ENSURES(subpass.rasterViews.size() == subpassData.rasterViews.size());
}

} // namespace

void NativeRenderSubpassBuilderImpl::addRenderTarget(
    const ccstd::string &name,
    AccessType accessType,
    const ccstd::string &slotName,
    gfx::LoadOp loadOp, gfx::StoreOp storeOp,
    const gfx::Color &color) {
    addRasterViewImpl<RasterSubpass_>(
        name,
        slotName,
        "",
        accessType,
        AttachmentType::RENDER_TARGET,
        loadOp,
        storeOp,
        gfx::ClearFlagBit::COLOR,
        color,
        nodeID,
        *renderGraph);
}

void NativeRenderSubpassBuilderImpl::addDepthStencil(
    const ccstd::string &name,
    AccessType accessType,
    const ccstd::string &depthSlotName,
    const ccstd::string &stencilSlotName,
    gfx::LoadOp loadOp, gfx::StoreOp storeOp,
    float depth, uint8_t stencil, gfx::ClearFlagBit clearFlags) {
    addRasterViewImpl<RasterSubpass_>(
        name,
        depthSlotName,
        stencilSlotName,
        accessType,
        AttachmentType::DEPTH_STENCIL,
        loadOp,
        storeOp,
        clearFlags,
        gfx::Color{depth, static_cast<float>(stencil)},
        nodeID,
        *renderGraph);
}

// NOLINTNEXTLINE(bugprone-easily-swappable-parameters)
void NativeRenderSubpassBuilderImpl::addTexture(
    const ccstd::string &name, const ccstd::string &slotName,
    gfx::Sampler *sampler, uint32_t plane) {
    addSubpassComputeViewImpl(
        RasterSubpass_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{
            ccstd::pmr::string(slotName, renderGraph->get_allocator()),
            AccessType::READ,
            plane,
            gfx::ClearFlagBit::NONE,
            ClearValueType::NONE,
            ClearValue{},
            gfx::ShaderStageFlagBit::NONE,
            renderGraph->get_allocator()});
    if (sampler) {
        auto iter = layoutGraph->attributeIndex.find(std::string_view{slotName});
        if (iter != layoutGraph->attributeIndex.end()) {
            auto &data = renderGraph->getData(nodeID);
            data.samplers[iter->second.value] = sampler;
        }
    }
}

void NativeRenderSubpassBuilderImpl::addStorageBuffer(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addSubpassComputeViewImpl(
        RasterSubpass_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{std::allocator_arg, renderGraph->get_allocator(),
                    ccstd::pmr::string(slotName, renderGraph->get_allocator()), accessType});
}

void NativeRenderSubpassBuilderImpl::addStorageImage(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addSubpassComputeViewImpl(
        RasterSubpass_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{std::allocator_arg, renderGraph->get_allocator(),
                    ccstd::pmr::string(slotName, renderGraph->get_allocator()), accessType});
}

namespace {

template <class Tag>
void setSubpassResourceShaderStages(
    RenderGraph &rg,
    RenderGraph::vertex_descriptor subpassID,
    std::string_view name,
    gfx::ShaderStageFlagBit stageFlags) {
    auto &subpass = rg.value(Tag{}, subpassID);
    const auto passID = rg.get_parent(subpassID);
    CC_EXPECTS(passID != RenderGraph::null_vertex());
    CC_EXPECTS(rg.holds<RasterPass_>(passID));
    auto &pass = rg.value(RasterPass_{}, passID);
    CC_EXPECTS(subpass.subpassID < pass.subpassGraph.num_vertices());
    auto &subpassData = pass.subpassGraph.getSubpass(subpass.subpassID);
    CC_EXPECTS(subpass.rasterViews.size() == subpassData.rasterViews.size());
    {
        auto iter = subpassData.rasterViews.find(name);
        if (iter != subpassData.rasterViews.end()) {
            auto &view = iter->second;
            view.shaderStageFlags = stageFlags;
        }
    }
    {
        auto iter = subpassData.computeViews.find(name);
        if (iter != subpassData.computeViews.end()) {
            for (auto &view : iter->second) {
                view.shaderStageFlags = stageFlags;
            }
        }
    }
    {
        auto iter = subpass.rasterViews.find(name);
        if (iter != subpass.rasterViews.end()) {
            auto &view = iter->second;
            view.shaderStageFlags = stageFlags;
        }
    }
    {
        auto iter = subpass.computeViews.find(name);
        if (iter != subpass.computeViews.end()) {
            for (auto &view : iter->second) {
                view.shaderStageFlags = stageFlags;
            }
        }
    }
}

} // namespace

void NativeRenderSubpassBuilderImpl::setCustomShaderStages(
    const ccstd::string &name, gfx::ShaderStageFlagBit stageFlags) {
    setSubpassResourceShaderStages<RasterSubpass_>(*renderGraph, nodeID, name, stageFlags);
}

void NativeRenderSubpassBuilderImpl::setViewport(const gfx::Viewport &viewport) {
    auto &subpass = renderGraph->value(RasterSubpass_{}, nodeID);
    subpass.viewport = viewport;
}

RenderQueueBuilder *NativeRenderSubpassBuilderImpl::addQueue(
    QueueHint hint, const ccstd::string &phaseName, const ccstd::string &passName) {
    CC_EXPECTS(!phaseName.empty());
    CC_EXPECTS(layoutID != LayoutGraphData::null_vertex());

    const auto passLayoutID =
        passName.empty()
            ? layoutID
            : layoutGraph->locate(passName);
    CC_ENSURES(passLayoutID != LayoutGraphData::null_vertex());

    const auto phaseLayoutID = layoutGraph->locate(phaseName, passLayoutID);
    CC_ENSURES(phaseLayoutID != LayoutGraphData::null_vertex());

    auto queueID = addVertex2(
        Queue_{},
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(hint, phaseLayoutID,
                              passName.empty() ? LayoutGraphData::null_vertex() : passLayoutID),
        *renderGraph, nodeID);

    return new NativeRenderQueueBuilder(pipelineRuntime, renderGraph, queueID, layoutGraph, phaseLayoutID);
}

bool NativeRenderSubpassBuilderImpl::getShowStatistics() const {
    const auto &subpass = renderGraph->value(RasterSubpass_{}, nodeID);
    return subpass.showStatistics;
}

void NativeRenderSubpassBuilderImpl::setShowStatistics(bool enable) {
    auto &subpass = renderGraph->value(RasterSubpass_{}, nodeID);
    subpass.showStatistics = enable;
}

void NativeMultisampleRenderSubpassBuilder::resolveRenderTarget(
    const ccstd::string &source, const ccstd::string &target) { // NOLINT(bugprone-easily-swappable-parameters)
    auto &subpass = renderGraph->value(RasterSubpass_{}, nodeID);

    auto parentID = renderGraph->get_parent(nodeID);
    auto &pass = renderGraph->value(RasterPass_{}, parentID);
    auto &subpassData = pass.subpassGraph.getSubpass(subpass.subpassID);

    subpass.resolvePairs.emplace_back(
        ccstd::pmr::string(source.data(), renderGraph->get_allocator()),
        ccstd::pmr::string(target.data(), renderGraph->get_allocator()),
        ResolveFlags::COLOR,
        gfx::ResolveMode::AVERAGE,
        gfx::ResolveMode::NONE);

    subpassData.resolvePairs.emplace_back(subpass.resolvePairs.back());
}

void NativeMultisampleRenderSubpassBuilder::resolveDepthStencil(
    const ccstd::string &source, const ccstd::string &target,   // NOLINT(bugprone-easily-swappable-parameters)
    gfx::ResolveMode depthMode, gfx::ResolveMode stencilMode) { // NOLINT(bugprone-easily-swappable-parameters)
    auto &subpass = renderGraph->value(RasterSubpass_{}, nodeID);
    ResolveFlags flags = ResolveFlags::NONE;
    if (depthMode != gfx::ResolveMode::NONE) {
        flags |= ResolveFlags::DEPTH;
    }
    if (stencilMode != gfx::ResolveMode::NONE) {
        flags |= ResolveFlags::STENCIL;
    }

    auto parentID = renderGraph->get_parent(nodeID);
    auto &pass = renderGraph->value(RasterPass_{}, parentID);
    auto &subpassData = pass.subpassGraph.getSubpass(subpass.subpassID);

    subpass.resolvePairs.emplace_back(
        ccstd::pmr::string(source.data(), renderGraph->get_allocator()),
        ccstd::pmr::string(target.data(), renderGraph->get_allocator()),
        flags,
        depthMode,
        stencilMode);

    subpassData.resolvePairs.emplace_back(subpass.resolvePairs.back());
}

void NativeComputeSubpassBuilder::addRenderTarget(const ccstd::string &name, const ccstd::string &slotName) {
    addRasterViewImpl<ComputeSubpass_>(
        name,
        slotName,
        "",
        AccessType::READ,
        AttachmentType::RENDER_TARGET,
        gfx::LoadOp::LOAD,
        gfx::StoreOp::STORE,
        gfx::ClearFlagBit::NONE,
        gfx::Color{},
        nodeID,
        *renderGraph);
}

// NOLINTNEXTLINE(bugprone-easily-swappable-parameters)
void NativeComputeSubpassBuilder::addTexture(
    const ccstd::string &name, const ccstd::string &slotName,
    gfx::Sampler *sampler, uint32_t plane) {
    addSubpassComputeViewImpl(
        ComputeSubpass_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{
            ccstd::pmr::string(slotName, renderGraph->get_allocator()),
            AccessType::READ,
            plane,
            gfx::ClearFlagBit::NONE,
            ClearValueType::NONE,
            ClearValue{},
            gfx::ShaderStageFlagBit::NONE,
            renderGraph->get_allocator()});
    if (sampler) {
        auto iter = layoutGraph->attributeIndex.find(std::string_view{slotName});
        if (iter != layoutGraph->attributeIndex.end()) {
            auto &data = renderGraph->getData(nodeID);
            data.samplers[iter->second.value] = sampler;
        }
    }
}

void NativeComputeSubpassBuilder::addStorageBuffer(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addSubpassComputeViewImpl(
        ComputeSubpass_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{std::allocator_arg, renderGraph->get_allocator(),
                    ccstd::pmr::string(slotName, renderGraph->get_allocator()), accessType});
}

void NativeComputeSubpassBuilder::addStorageImage(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addSubpassComputeViewImpl(
        ComputeSubpass_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{std::allocator_arg, renderGraph->get_allocator(),
                    ccstd::pmr::string(slotName, renderGraph->get_allocator()), accessType});
}

void NativeComputeSubpassBuilder::setCustomShaderStages(
    const ccstd::string &name, gfx::ShaderStageFlagBit stageFlags) {
    setSubpassResourceShaderStages<ComputeSubpass_>(*renderGraph, nodeID, name, stageFlags);
}

ComputeQueueBuilder *NativeComputeSubpassBuilder::addQueue(
    const ccstd::string &phaseName, const ccstd::string &passName) {
    CC_EXPECTS(!phaseName.empty());
    CC_EXPECTS(layoutID != LayoutGraphData::null_vertex());

    const auto passLayoutID =
        passName.empty()
            ? layoutID
            : layoutGraph->locate(passName);
    CC_ENSURES(passLayoutID != LayoutGraphData::null_vertex());

    const auto phaseLayoutID = layoutGraph->locate(phaseName, passLayoutID);
    CC_ENSURES(phaseLayoutID != LayoutGraphData::null_vertex());

    auto queueID = addVertex2(
        Queue_{},
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(phaseLayoutID,
                              passName.empty() ? LayoutGraphData::null_vertex() : passLayoutID),
        *renderGraph, nodeID);

    return new NativeComputeQueueBuilder(pipelineRuntime, renderGraph, queueID, layoutGraph, phaseLayoutID);
}

namespace {

CullingFlags makeCullingFlags(const LightInfo &light) {
    auto cullingFlags = CullingFlags::NONE;
    if (light.culledByLight) {
        cullingFlags |= CullingFlags::LIGHT_FRUSTUM;
    } else {
        cullingFlags |= CullingFlags::CAMERA_FRUSTUM;
        if (light.light) {
            cullingFlags |= CullingFlags::LIGHT_BOUNDS;
        }
    }
    return cullingFlags;
}

} // namespace

void NativeRenderQueueBuilder::addSceneOfCamera(
    scene::Camera *camera, LightInfo light, SceneFlags sceneFlags) {
    const auto *pLight = light.light.get();
    SceneData scene(camera->getScene(), camera, sceneFlags, light, makeCullingFlags(light), light.light);
    auto sceneID = addVertex2(
        Scene_{},
        std::forward_as_tuple("Camera"),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(std::move(scene)),
        *renderGraph, nodeID);
    CC_ENSURES(sceneID != RenderGraph::null_vertex());

    auto &data = renderGraph->getData(sceneID);

    setCameraUBOValues(
        *camera,
        *layoutGraph,
        *pipelineRuntime->getPipelineSceneData(),
        camera->getScene()->getMainLight(), data);

    // notice: if light is not directional light, csm will be nullptr
    const auto *csm = getBuiltinShadowCSM(
        *pipelineRuntime, *camera,
        dynamic_cast<const scene::DirectionalLight *>(pLight));

    if (any(sceneFlags & SceneFlags::SHADOW_CASTER)) {
        if (pLight) {
            setShadowUBOLightView(
                pipelineRuntime->getDevice(),
                *layoutGraph,
                *pipelineRuntime->getPipelineSceneData(),
                csm, // csm might be nullptr
                *pLight, light.level, data);
        }
    } else {
        const auto *pDirLight = camera->getScene()->getMainLight();
        if (pDirLight) {
            setShadowUBOView(*pipelineRuntime->getDevice(),
                             *layoutGraph,
                             *pipelineRuntime->getPipelineSceneData(),
                             *pDirLight, data);
        }
    }
    setLegacyTextureUBOView(
        *pipelineRuntime->getDevice(),
        *layoutGraph,
        *pipelineRuntime->getPipelineSceneData(),
        data);
}

void NativeSceneBuilder::useLightFrustum(
    IntrusivePtr<scene::Light> light, uint32_t csmLevel, const scene::Camera *optCamera) {
    auto &sceneData = renderGraph->value(Scene_{}, nodeID);
    sceneData.light.light = light;
    sceneData.light.level = csmLevel;
    sceneData.light.culledByLight = true;
    if (optCamera) {
        sceneData.camera = optCamera;
    }

    // Disable camera frustum projection
    sceneData.cullingFlags &= ~CullingFlags::CAMERA_FRUSTUM;

    // Enable light frustum projection
    sceneData.cullingFlags |= CullingFlags::LIGHT_FRUSTUM;

    if (any(sceneData.flags & SceneFlags::NON_BUILTIN)) {
        return;
    }

    switch (light->getType()) {
        case scene::LightType::DIRECTIONAL: {
            setBuiltinDirectionalLightFrustumConstants(
                sceneData.camera, dynamic_cast<const scene::DirectionalLight *>(light.get()), csmLevel);
        } break;
        case scene::LightType::SPOT: {
            setBuiltinSpotLightFrustumConstants(
                dynamic_cast<const scene::SpotLight *>(light.get()));
        } break;
        case scene::LightType::SPHERE:
        case scene::LightType::POINT: {
            auto &data = renderGraph->getData(nodeID);
            setShadowUBOLightView(pipelineRuntime->getDevice(), *layoutGraph,
                                  *pipelineRuntime->getPipelineSceneData(), nullptr, *light, csmLevel, data);
        } break;
        default:
            // noop
            break;
    }
}

namespace {

void setupLegacyUniforms(
    NativeSetter &setter,
    const PipelineRuntime &pipelineRuntime,
    const LayoutGraphData &layoutGraph,
    const scene::Camera *camera,
    cc::scene::DirectionalLight *mainLight,
    scene::Light *light,
    RenderData &data) {
    setCameraUBOValues(
        *camera,
        layoutGraph,
        *pipelineRuntime.getPipelineSceneData(),
        mainLight,
        data);

    if (light) {
        switch (light->getType()) {
            case scene::LightType::DIRECTIONAL: {
                const auto *pDirLight = dynamic_cast<const scene::DirectionalLight *>(light);
                setter.setBuiltinDirectionalLightConstants(pDirLight, camera);
            } break;
            case scene::LightType::SPHERE: {
                const auto *pSphereLight = dynamic_cast<const scene::SphereLight *>(light);
                setter.setBuiltinSphereLightConstants(pSphereLight, camera);
            } break;
            case scene::LightType::SPOT: {
                const auto *pSpotLight = dynamic_cast<const scene::SpotLight *>(light);
                setter.setBuiltinSpotLightConstants(pSpotLight, camera);
            } break;
            case scene::LightType::POINT: {
                const auto *pPointLight = dynamic_cast<const scene::PointLight *>(light);
                setter.setBuiltinPointLightConstants(pPointLight, camera);
            } break;
            default:
                // noop
                break;
        }
    }

    // set builtin legacy ubo
    setLegacyTextureUBOView(
        *pipelineRuntime.getDevice(),
        layoutGraph,
        *pipelineRuntime.getPipelineSceneData(),
        data);
}

} // namespace

SceneBuilder *NativeRenderQueueBuilder::addScene(
    const scene::Camera *camera, SceneFlags sceneFlags,
    scene::Light *light, scene::RenderScene *scene) {
    const auto sceneID = addVertex2(
        Scene_{},
        std::forward_as_tuple("Scene"),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(
            scene ? scene : camera->getScene(), // Scene and camera should be decoupled.
            camera,                             // They are coupled for now.
            sceneFlags,
            LightInfo{nullptr, 0},
            // Objects are projected to camera by default and are culled further if light is available.
            light ? CullingFlags::CAMERA_FRUSTUM | CullingFlags::LIGHT_BOUNDS
                  : CullingFlags::CAMERA_FRUSTUM,
            light),
        *renderGraph, nodeID);
    CC_ENSURES(sceneID != RenderGraph::null_vertex());

    auto builder = std::make_unique<NativeSceneBuilder>(
        pipelineRuntime,
        renderGraph,
        sceneID,
        layoutGraph,
        layoutID);

    if (!any(sceneFlags & SceneFlags::NON_BUILTIN)) {
        // objects are projected to camera, set camera ubo
        auto &data = renderGraph->getData(sceneID);
        cc::scene::DirectionalLight *mainLight = nullptr;
        if (scene) {
            mainLight = scene->getMainLight();
        } else if (camera && camera->getScene()) {
            mainLight = camera->getScene()->getMainLight();
        }
        setupLegacyUniforms(
            *builder,
            *pipelineRuntime,
            *layoutGraph,
            camera,
            mainLight,
            light,
            data);
    }

#if CC_USE_GEOMETRY_RENDERER
    if (any(sceneFlags & SceneFlags::GEOMETRY)) {
        auto &data = renderGraph->getData(sceneID);
        data.custom = cc::pipeline::GEOMETRY_RENDERER_COMMAND;
    }
#endif

    if (any(sceneFlags & SceneFlags::UI)) {
        CC_EXPECTS(camera);
        const auto passOrSubpassId = renderGraph->get_parent(nodeID);

        const auto passLayoutId = layoutGraph->locate("default");
        const auto phaseLayoutId = layoutGraph->locate("default", passLayoutId);

        const auto queueId = addVertex2(
            Queue_{},
            std::forward_as_tuple("UI Queue"),
            std::forward_as_tuple("default"),
            std::forward_as_tuple(),
            std::forward_as_tuple(),
            std::forward_as_tuple(QueueHint::BLEND, phaseLayoutId, passLayoutId),
            *renderGraph,
            passOrSubpassId);
        // The separate 2D queue must draw inside the same viewport as its source queue.
        renderGraph->value(Queue_{}, queueId).viewport = renderGraph->value(Queue_{}, nodeID).viewport;

        const auto sceneId = addVertex2(
            Blit_{},
            std::forward_as_tuple("UI"),
            std::forward_as_tuple(),
            std::forward_as_tuple(),
            std::forward_as_tuple(),
            std::forward_as_tuple(
                IntrusivePtr<Material>{},
                RenderGraph::null_vertex(),
                SceneFlags::NONE,
                camera,
                BlitType::DRAW_2D),
            *renderGraph,
            queueId);
    }

    if (any(sceneFlags & SceneFlags::PROFILER)) {
        addProfiler(camera);
    }

    return builder.release();
}

void NativeRenderQueueBuilder::addFullscreenQuad(
    Material *material, uint32_t passID, SceneFlags sceneFlags) {
    std::string_view name = "FullscreenQuad";
    auto drawID = addVertex2(
        Blit_{},
        std::forward_as_tuple(name),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(material, passID, sceneFlags, nullptr, BlitType::FULLSCREEN_QUAD),
        *renderGraph, nodeID);
    CC_ENSURES(drawID != RenderGraph::null_vertex());
}

void NativeRenderQueueBuilder::addCameraQuad(
    scene::Camera *camera, cc::Material *material, uint32_t passID,
    SceneFlags sceneFlags) {
    std::string_view name = "CameraQuad";
    auto drawID = addVertex2(
        Blit_{},
        std::forward_as_tuple(name),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(material, passID, sceneFlags, camera, BlitType::FULLSCREEN_QUAD),
        *renderGraph, nodeID);
    CC_ENSURES(drawID != RenderGraph::null_vertex());

    auto &data = renderGraph->getData(drawID);

    setCameraUBOValues(
        *camera,
        *layoutGraph,
        *pipelineRuntime->getPipelineSceneData(),
        camera->getScene()->getMainLight(), data);

    if (any(sceneFlags & SceneFlags::SHADOW_CASTER)) {
        // noop
    } else {
        const auto *pDirLight = camera->getScene()->getMainLight();
        if (pDirLight) {
            setShadowUBOView(*pipelineRuntime->getDevice(),
                             *layoutGraph,
                             *pipelineRuntime->getPipelineSceneData(),
                             *pDirLight, data);
        }
    }
    setLegacyTextureUBOView(
        *pipelineRuntime->getDevice(),
        *layoutGraph,
        *pipelineRuntime->getPipelineSceneData(),
        data);
}

void NativeRenderQueueBuilder::addDraw3D(
    const scene::Camera *camera,
    const std::vector<scene::Model *> &models,
    SceneFlags sceneFlags) {
    CC_EXPECTS(camera);
    ccstd::pmr::vector<IntrusivePtr<scene::Model>> models2(renderGraph->get_allocator());
    models2.reserve(models.size());
    for (auto *const model : models) {
        models2.emplace_back(model);
    }
    Blit blit(
        camera,
        BlitType::DRAW_3D,
        std::move(models2),
        renderGraph->get_allocator());

    const auto sceneId = addVertex2(
        Blit_{},
        std::forward_as_tuple("Draw3D"),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(std::move(blit)),
        *renderGraph,
        nodeID);

    if (!any(sceneFlags & SceneFlags::NON_BUILTIN)) {
        // objects are projected to camera, set camera ubo
        auto &data = renderGraph->getData(sceneId);
        setupLegacyUniforms(
            *this,
            *pipelineRuntime,
            *layoutGraph,
            camera,
            camera->getScene()->getMainLight(),
            nullptr,
            data);
    }
}

void NativeRenderQueueBuilder::addDraw2D(const scene::Camera *camera) {
    CC_EXPECTS(camera);
    const auto sceneId = addVertex2(
        Blit_{},
        std::forward_as_tuple("Draw2D"),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(
            IntrusivePtr<Material>{},
            RenderGraph::null_vertex(),
            SceneFlags::NONE,
            camera,
            BlitType::DRAW_2D),
        *renderGraph,
        nodeID);
}

void NativeRenderQueueBuilder::addProfiler(const scene::Camera *camera) {
    CC_EXPECTS(camera);
    const auto passOrSubpassId = renderGraph->get_parent(nodeID);

    const auto passLayoutId = layoutGraph->locate("default");
    const auto phaseLayoutId = layoutGraph->locate("default", passLayoutId);

    const auto queueId = addVertex2(
        Queue_{},
        std::forward_as_tuple("Profiler Queue"),
        std::forward_as_tuple("default"),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(QueueHint::BLEND, phaseLayoutId, passLayoutId),
        *renderGraph,
        passOrSubpassId);

#if CC_USE_DEBUG_RENDERER
    const auto debugId = addVertex2(
        Blit_{},
        std::forward_as_tuple("DebugRenderer"),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(
            IntrusivePtr<Material>{},
            RenderGraph::null_vertex(),
            SceneFlags::NONE,
            nullptr,
            BlitType::FULLSCREEN_QUAD),
        *renderGraph,
        queueId);
    auto &debugData = renderGraph->getData(debugId);
    debugData.custom = cc::pipeline::DEBUG_RENDERER_COMMAND;
    setCameraUBOValues(
        *camera,
        *layoutGraph,
        *pipelineRuntime->getPipelineSceneData(),
        camera->getScene() ? camera->getScene()->getMainLight() : nullptr,
        debugData);
#endif

    const auto sceneId = addVertex2(
        Blit_{},
        std::forward_as_tuple("Profiler"),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(
            IntrusivePtr<Material>{},
            RenderGraph::null_vertex(),
            SceneFlags::NONE,
            nullptr,
            BlitType::DRAW_PROFILE),
        *renderGraph,
        queueId);

    auto &data = renderGraph->getData(sceneId);
    setMat4Impl(data, *layoutGraph, "cc_matProj", camera->getMatProj());
}

void NativeRenderQueueBuilder::clearRenderTarget(const ccstd::string &name, const gfx::Color &color) {
    ccstd::pmr::vector<ClearView> clears(renderGraph->get_allocator());
    clears.emplace_back(name.c_str(), gfx::ClearFlagBit::COLOR, color);

    auto clearID = addVertex2(
        Clear_{},
        std::forward_as_tuple("ClearRenderTarget"),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(std::move(clears)),
        *renderGraph, nodeID);
    CC_ENSURES(clearID != RenderGraph::null_vertex());
}

void NativeRenderQueueBuilder::setViewport(const gfx::Viewport &viewport) {
    auto &queue = renderGraph->value(Queue_{}, nodeID);
    queue.viewport = viewport;
}

void NativeRenderQueueBuilder::addCustomCommand(std::string_view customBehavior) {
    std::string_view name = "FullscreenQuad";
    auto drawID = addVertex2(
        Blit_{},
        std::forward_as_tuple(name),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(
            IntrusivePtr<cc::Material>{},
            RenderGraph::null_vertex(),
            SceneFlags::NONE,
            nullptr,
            BlitType::FULLSCREEN_QUAD),
        *renderGraph, nodeID);
    CC_ENSURES(drawID != RenderGraph::null_vertex());
    auto &data = renderGraph->getData(drawID);
    data.custom = customBehavior;
}

RenderQueueBuilder *NativeRenderPassBuilder::addQueue(
    QueueHint hint, const ccstd::string &phaseName, const ccstd::string &passName) {
    CC_EXPECTS(!phaseName.empty());
    CC_EXPECTS(layoutID != LayoutGraphData::null_vertex());

    const auto passLayoutID =
        passName.empty()
            ? layoutID
            : layoutGraph->locate(passName);
    CC_ENSURES(passLayoutID != LayoutGraphData::null_vertex());

    const auto phaseLayoutID = layoutGraph->locate(phaseName, passLayoutID);
    CC_ENSURES(phaseLayoutID != LayoutGraphData::null_vertex());

    auto queueID = addVertex2(
        Queue_{},
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(hint, phaseLayoutID,
                              passName.empty() ? LayoutGraphData::null_vertex() : passLayoutID),
        *renderGraph, nodeID);

    return new NativeRenderQueueBuilder(pipelineRuntime, renderGraph, queueID, layoutGraph, phaseLayoutID);
}

namespace {

template <class SubpassBuilder>
SubpassBuilder *addRenderSubpassImpl(
    const PipelineRuntime *pipelineRuntime,
    RenderGraph &renderGraph, RenderGraph::vertex_descriptor passID,
    const LayoutGraphData &layoutGraph, LayoutGraphData::vertex_descriptor passLayoutID,
    const ccstd::string &subpassName,
    uint32_t count, uint32_t quality) { // NOLINT(bugprone-easily-swappable-parameters)
    auto &pass = renderGraph.value(RasterPass_{}, passID);

    auto [subpassID, subpassLayoutID] = addRenderSubpassVertex(
        pass, renderGraph, passID, layoutGraph, passLayoutID, subpassName, count, quality);

    auto *builder = ccnew SubpassBuilder(
        pipelineRuntime, &renderGraph, subpassID, &layoutGraph, subpassLayoutID);

    updateRasterPassConstants(pass.width, pass.height, *builder);

    return builder;
}

} // namespace

RenderSubpassBuilder *NativeRenderPassBuilder::addRenderSubpass(const ccstd::string &subpassName) {
    return addRenderSubpassImpl<NativeRenderSubpassBuilder>(
        pipelineRuntime, *renderGraph, nodeID, *layoutGraph, layoutID, subpassName, 1, 0);
}

MultisampleRenderSubpassBuilder *NativeRenderPassBuilder::addMultisampleRenderSubpass(
    uint32_t count, uint32_t quality, const ccstd::string &subpassName) { // NOLINT(bugprone-easily-swappable-parameters)
    return addRenderSubpassImpl<NativeMultisampleRenderSubpassBuilder>(
        pipelineRuntime, *renderGraph, nodeID, *layoutGraph, layoutID, subpassName, count, quality);
}

ComputeSubpassBuilder *NativeRenderPassBuilder::addComputeSubpass(const ccstd::string &subpassName) {
    auto &pass = renderGraph->value(RasterPass_{}, nodeID);
    const auto subpassIndex = pass.subpassGraph.add_vertex(subpassName);

    auto subpassID = addVertex2(
        ComputeSubpass_{},
        std::forward_as_tuple(subpassName),
        std::forward_as_tuple(subpassName),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(subpassIndex),
        *renderGraph, nodeID);

    auto subpassLayoutID = LayoutGraphData::null_vertex();
    if constexpr (ENABLE_SUBPASS) {
        subpassLayoutID = layoutGraph->locate(subpassName, layoutID);
    } else {
        subpassLayoutID = layoutGraph->locate(subpassName);
    }
    CC_EXPECTS(subpassLayoutID != LayoutGraphData::null_vertex());

    auto *builder = ccnew NativeComputeSubpassBuilder(
        pipelineRuntime, renderGraph, subpassID, layoutGraph, subpassLayoutID);
    updateRasterPassConstants(pass.width, pass.height, *builder);

    return builder;
}

void NativeRenderPassBuilder::setViewport(const gfx::Viewport &viewport) {
    auto &pass = renderGraph->value(RasterPass_{}, nodeID);
    pass.viewport = viewport;
}

void NativeRenderPassBuilder::setVersion(const ccstd::string &name, uint64_t version) {
    // noop
}

void NativeMultisampleRenderPassBuilder::addRenderTarget(
    const ccstd::string &name, gfx::LoadOp loadOp, gfx::StoreOp storeOp, const gfx::Color &color) {
    addRasterViewImpl<RasterSubpass_>(
        name,
        "",
        "",
        AccessType::WRITE,
        AttachmentType::RENDER_TARGET,
        loadOp,
        storeOp,
        gfx::ClearFlagBit::COLOR,
        color,
        subpassID,
        *renderGraph);
}

void NativeMultisampleRenderPassBuilder::addDepthStencil(
    const ccstd::string &name, gfx::LoadOp loadOp, gfx::StoreOp storeOp,
    float depth, uint8_t stencil, gfx::ClearFlagBit clearFlags) { // NOLINT(bugprone-easily-swappable-parameters)
    addRasterViewImpl<RasterSubpass_>(
        name,
        "",
        "",
        AccessType::WRITE,
        AttachmentType::DEPTH_STENCIL,
        loadOp,
        storeOp,
        clearFlags,
        gfx::Color{depth, static_cast<float>(stencil)},
        subpassID,
        *renderGraph);
}

void NativeMultisampleRenderPassBuilder::addTexture(
    const ccstd::string &name, const ccstd::string &slotName, // NOLINT(bugprone-easily-swappable-parameters)
    gfx::Sampler *sampler, uint32_t plane) {
    addSubpassComputeViewImpl(
        RasterSubpass_{},
        *renderGraph,
        subpassID,
        name,
        ComputeView{
            ccstd::pmr::string(slotName, renderGraph->get_allocator()),
            AccessType::READ,
            plane,
            gfx::ClearFlagBit::NONE,
            ClearValueType::NONE,
            ClearValue{},
            gfx::ShaderStageFlagBit::NONE,
            renderGraph->get_allocator()});
    if (sampler) {
        auto iter = layoutGraph->attributeIndex.find(std::string_view{slotName});
        if (iter != layoutGraph->attributeIndex.end()) {
            auto &data = renderGraph->getData(subpassID);
            data.samplers[iter->second.value] = sampler;
        }
    }
}

void NativeMultisampleRenderPassBuilder::addStorageBuffer(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addSubpassComputeViewImpl(
        RasterSubpass_{},
        *renderGraph,
        subpassID,
        name,
        ComputeView{std::allocator_arg, renderGraph->get_allocator(),
                    ccstd::pmr::string(slotName, renderGraph->get_allocator()), accessType});
}

void NativeMultisampleRenderPassBuilder::addStorageImage(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addSubpassComputeViewImpl(
        RasterSubpass_{},
        *renderGraph,
        subpassID,
        name,
        ComputeView{std::allocator_arg, renderGraph->get_allocator(),
                    ccstd::pmr::string(slotName, renderGraph->get_allocator()), accessType});
}

RenderQueueBuilder *NativeMultisampleRenderPassBuilder::addQueue(
    QueueHint hint, const ccstd::string &phaseName, const ccstd::string &passName) {
    CC_EXPECTS(!phaseName.empty());
    CC_EXPECTS(subpassLayoutID == layoutID);
    CC_EXPECTS(subpassLayoutID != LayoutGraphData::null_vertex());

    const auto passLayoutID =
        passName.empty()
            ? layoutID
            : layoutGraph->locate(passName);
    CC_ENSURES(passLayoutID != LayoutGraphData::null_vertex());

    const auto phaseLayoutID = layoutGraph->locate(phaseName, passLayoutID);
    CC_ENSURES(phaseLayoutID != LayoutGraphData::null_vertex());

    auto queueID = addVertex2(
        Queue_{},
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(hint, phaseLayoutID,
                              passName.empty() ? LayoutGraphData::null_vertex() : passLayoutID),
        *renderGraph, subpassID);

    return new NativeRenderQueueBuilder(pipelineRuntime, renderGraph, queueID, layoutGraph, phaseLayoutID);
}

void NativeMultisampleRenderPassBuilder::setViewport(const gfx::Viewport &viewport) {
    auto &subpass = renderGraph->value(RasterSubpass_{}, subpassID);
    subpass.viewport = viewport;
}

void NativeMultisampleRenderPassBuilder::setVersion(const ccstd::string &name, uint64_t version) {
    // noop
}

bool NativeMultisampleRenderPassBuilder::getShowStatistics() const {
    const auto &subpass = renderGraph->value(RasterSubpass_{}, subpassID);
    return subpass.showStatistics;
}

void NativeMultisampleRenderPassBuilder::setShowStatistics(bool enable) {
    auto &subpass = renderGraph->value(RasterSubpass_{}, subpassID);
    subpass.showStatistics = enable;
}

void NativeMultisampleRenderPassBuilder::resolveRenderTarget(
    const ccstd::string &source, const ccstd::string &target) { // NOLINT(bugprone-easily-swappable-parameters)
    auto &subpass = renderGraph->value(RasterSubpass_{}, subpassID);

    auto &pass = renderGraph->value(RasterPass_{}, nodeID);
    auto &subpassData = pass.subpassGraph.getSubpass(subpass.subpassID);

    subpass.resolvePairs.emplace_back(
        ccstd::pmr::string(source.data(), renderGraph->get_allocator()),
        ccstd::pmr::string(target.data(), renderGraph->get_allocator()),
        ResolveFlags::COLOR,
        gfx::ResolveMode::AVERAGE,
        gfx::ResolveMode::NONE);

    subpassData.resolvePairs.emplace_back(subpass.resolvePairs.back());
}

void NativeMultisampleRenderPassBuilder::resolveDepthStencil(
    const ccstd::string &source, const ccstd::string &target,   // NOLINT(bugprone-easily-swappable-parameters)
    gfx::ResolveMode depthMode, gfx::ResolveMode stencilMode) { // NOLINT(bugprone-easily-swappable-parameters)
    auto &subpass = renderGraph->value(RasterSubpass_{}, subpassID);
    ResolveFlags flags = ResolveFlags::NONE;
    if (depthMode != gfx::ResolveMode::NONE) {
        flags |= ResolveFlags::DEPTH;
    }
    if (stencilMode != gfx::ResolveMode::NONE) {
        flags |= ResolveFlags::STENCIL;
    }

    auto &pass = renderGraph->value(RasterPass_{}, nodeID);
    auto &subpassData = pass.subpassGraph.getSubpass(subpass.subpassID);

    subpass.resolvePairs.emplace_back(
        ccstd::pmr::string(source.data(), renderGraph->get_allocator()),
        ccstd::pmr::string(target.data(), renderGraph->get_allocator()),
        flags,
        depthMode,
        stencilMode);

    subpassData.resolvePairs.emplace_back(subpass.resolvePairs.back());
}

// NativeComputeQueue
void NativeComputeQueueBuilder::addDispatch(
    uint32_t threadGroupCountX, uint32_t threadGroupCountY, uint32_t threadGroupCountZ,
    Material *material, uint32_t passID) {
    std::string_view name("Dispatch");
    addVertex2(
        Dispatch_{},
        std::forward_as_tuple(name),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(
            material,
            passID,
            threadGroupCountX,
            threadGroupCountY,
            threadGroupCountZ),
        *renderGraph, nodeID);
}

// NOLINTNEXTLINE(bugprone-easily-swappable-parameters)
void NativeComputePassBuilder::addTexture(
    const ccstd::string &name, const ccstd::string &slotName,
    gfx::Sampler *sampler, uint32_t plane) {
    addPassComputeViewImpl(
        Compute_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{
            ccstd::pmr::string(slotName, renderGraph->get_allocator()),
            AccessType::READ,
            plane,
            gfx::ClearFlagBit::NONE,
            ClearValueType::NONE,
            ClearValue{},
            gfx::ShaderStageFlagBit::NONE,
            renderGraph->get_allocator()});
    if (sampler) {
        const auto iter = layoutGraph->attributeIndex.find(std::string_view{slotName});
        if (iter != layoutGraph->attributeIndex.end()) {
            auto &data = renderGraph->getData(nodeID);
            data.samplers[iter->second.value] = sampler;
        }
    }
}

void NativeComputePassBuilder::addStorageBuffer(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addPassComputeViewImpl(
        Compute_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{std::allocator_arg, renderGraph->get_allocator(),
                    ccstd::pmr::string(slotName, renderGraph->get_allocator()), accessType});
}

void NativeComputePassBuilder::addStorageImage(
    const ccstd::string &name, AccessType accessType, const ccstd::string &slotName) {
    addPassComputeViewImpl(
        Compute_{},
        *renderGraph,
        nodeID,
        name,
        ComputeView{std::allocator_arg, renderGraph->get_allocator(),
                    ccstd::pmr::string(slotName, renderGraph->get_allocator()), accessType});
}

void NativeComputePassBuilder::addMaterialTexture(
    const ccstd::string &resourceName, gfx::ShaderStageFlagBit flags) {
    auto &pass = renderGraph->value(Compute_{}, nodeID);
    pass.textures.emplace(resourceName, flags);
}

void NativeComputePassBuilder::setCustomShaderStages(
    const ccstd::string &name, gfx::ShaderStageFlagBit stageFlags) {
    auto &pass = renderGraph->value(Compute_{}, nodeID);
    {
        auto iter = pass.computeViews.find(std::string_view{name});
        if (iter != pass.computeViews.end()) {
            for (auto &view : iter->second) {
                view.shaderStageFlags = stageFlags;
            }
        }
    }
}

ComputeQueueBuilder *NativeComputePassBuilder::addQueue(
    const ccstd::string &phaseName, const ccstd::string &passName) {
    CC_EXPECTS(!phaseName.empty());
    CC_EXPECTS(layoutID != LayoutGraphData::null_vertex());

    const auto passLayoutID =
        passName.empty()
            ? layoutID
            : layoutGraph->locate(passName);
    CC_ENSURES(passLayoutID != LayoutGraphData::null_vertex());

    const auto phaseLayoutID = layoutGraph->locate(phaseName, passLayoutID);
    CC_ENSURES(phaseLayoutID != LayoutGraphData::null_vertex());

    auto queueID = addVertex2(
        Queue_{},
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(phaseName),
        std::forward_as_tuple(),
        std::forward_as_tuple(),
        std::forward_as_tuple(QueueHint::NONE, phaseLayoutID,
                              passName.empty() ? LayoutGraphData::null_vertex() : passLayoutID),
        *renderGraph, nodeID);

    return new NativeComputeQueueBuilder(pipelineRuntime, renderGraph, queueID, layoutGraph, phaseLayoutID);
}

} // namespace render

} // namespace cc
