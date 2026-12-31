/****************************************************************************
 Copyright (c) 2019-2023 Xiamen Yaji Software Co., Ltd.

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

#include "2d/renderer/Batcher2d.h"
#include "application/ApplicationManager.h"
#include "base/TypeDef.h"
#include "core/Root.h"
#include "core/scene-graph/Scene.h"
#include "editor-support/MiddlewareManager.h"
#include "renderer/pipeline/Define.h"
#include "scene/Pass.h"
#include "scene/RenderScene.h"
#if CC_USE_WORLD_UI
#include "renderer/pipeline/PipelineStateManager.h"
#include "renderer/gfx-base/GFXCommandBuffer.h"
#endif

namespace cc {

namespace {

const bool ENABLE_SORTING_2D = true;
int32_t sorting2DCount{0};

CC_FORCE_INLINE void fillIndexBuffers(RenderDrawInfo* drawInfo) { // NOLINT(readability-convert-member-functions-to-static)
    uint16_t* ib = drawInfo->getIDataBuffer();

    UIMeshBuffer* buffer = drawInfo->getMeshBuffer();
    uint32_t indexOffset = buffer->getIndexOffset();

    uint16_t* indexb = drawInfo->getIbBuffer();
    uint32_t indexCount = drawInfo->getIbCount();

    memcpy(&ib[indexOffset], indexb, indexCount * sizeof(uint16_t));
    indexOffset += indexCount;

    buffer->setIndexOffset(indexOffset);
}

CC_FORCE_INLINE void fillVertexBuffers(RenderEntity* entity, RenderDrawInfo* drawInfo) { // NOLINT(readability-convert-member-functions-to-static)
    Node* node = entity->getNode();
    const Mat4& matrix = node->getWorldMatrix();
    uint8_t stride = drawInfo->getStride();
    uint32_t size = drawInfo->getVbCount() * stride;
    float* vbBuffer = drawInfo->getVbBuffer();
    for (int i = 0; i < size; i += stride) {
        Render2dLayout* curLayout = drawInfo->getRender2dLayout(i);
        // make sure that the layout of Vec3 is three consecutive floats
        static_assert(sizeof(Vec3) == 3 * sizeof(float));
        // cast to reduce value copy instructions
        reinterpret_cast<Vec3*>(vbBuffer + i)->transformMat4(curLayout->position, matrix);
    }
}

CC_FORCE_INLINE void setIndexRange(RenderDrawInfo* drawInfo) { // NOLINT(readability-convert-member-functions-to-static)
    UIMeshBuffer* buffer = drawInfo->getMeshBuffer();
    uint32_t indexOffset = drawInfo->getIndexOffset();
    uint32_t indexCount = drawInfo->getIbCount();
    indexOffset += indexCount;
    if (buffer->getIndexOffset() < indexOffset) {
        buffer->setIndexOffset(indexOffset);
    }
}

CC_FORCE_INLINE void fillColor(RenderEntity* entity, RenderDrawInfo* drawInfo) { // NOLINT(readability-convert-member-functions-to-static)
    uint8_t stride = drawInfo->getStride();
    uint32_t size = drawInfo->getVbCount() * stride;
    float* vbBuffer = drawInfo->getVbBuffer();
    Color temp = entity->getColor();

    uint32_t offset = 0;
    for (int i = 0; i < size; i += stride) {
        offset = i + 5;
        // NOTE: Only support RGBA32F (4 floats) color fomat now.
        // Spine set 'UIRenderer._useVertexOpacity = true', it uses RGBA32 (4 bytes) color and fills color in Skeleton._updateColor and spine/simple.ts assembler.
        // So for Spine rendering, it will never go here to fill color.
        vbBuffer[offset] = static_cast<float>(temp.r) / 255.0F;
        vbBuffer[offset + 1] = static_cast<float>(temp.g) / 255.0F;
        vbBuffer[offset + 2] = static_cast<float>(temp.b) / 255.0F;
        vbBuffer[offset + 3] = entity->getOpacity();
    }
}

} // namespace

Batcher2d::Batcher2d() : Batcher2d(nullptr) {
}

Batcher2d::Batcher2d(Root* root)
: _drawBatchPool([]() { return ccnew scene::DrawBatch2D(); }, [](auto* obj) { delete obj; }, 10U) {
    if (root == nullptr) {
        root = Root::getInstance();
    }
    _root = root;
    _device = _root->getDevice();
    _stencilManager = StencilManager::getInstance();

    _recordedRendererInfoQueue.reserve(100);
}

Batcher2d::~Batcher2d() { // NOLINT
    _drawBatchPool.destroy();

    for (auto iter : _descriptorSetCache) {
        delete iter.second;
    }

    for (auto* drawBatch : _batches) {
        delete drawBatch;
    }
    _attributes.clear();

    if (_maskClearModel != nullptr) {
        Root::getInstance()->destroyModel(_maskClearModel);
        _maskClearModel = nullptr;
    }
    if (_maskModelMesh != nullptr) {
        _maskModelMesh->destroy();
        _maskModelMesh = nullptr;
    }
    _maskClearMtl = nullptr;
    _maskAttributes.clear();
#if CC_USE_WORLD_UI_DIRECT
    _canvasProxies.clear();
#endif
}

ccstd::vector<RecordedRendererInfo>& Batcher2d::getRecordedRendererInfoQueue() {
    return _recordedRendererInfoQueue;
}

void Batcher2d::syncMeshBuffersToNative(uint16_t accId, ccstd::vector<UIMeshBuffer*>&& buffers) {
    _meshBuffersMap[accId] = std::move(buffers);
}

UIMeshBuffer* Batcher2d::getMeshBuffer(uint16_t accId, uint16_t bufferId) { // NOLINT(bugprone-easily-swappable-parameters)
    const auto& map = _meshBuffersMap[accId];
    return map[bufferId];
}

gfx::Device* Batcher2d::getDevice() {
    if (_device == nullptr) {
        _device = Root::getInstance()->getDevice();
    }
    return _device;
}

void Batcher2d::updateDescriptorSet() {
}

#if CC_USE_WORLD_UI_DIRECT
ccstd::unordered_map<const scene::SubModel*, scene::RenderScene*> Batcher2d::_canvasProxies;

void Batcher2d::setCanvasProxy(scene::SubModel *model, scene::RenderScene *content) { // NOLINT(readability-convert-member-functions-to-static)
    if (content) {
        _canvasProxies[model] = content;
    } else {
        _canvasProxies.erase(model);
    }
}

bool Batcher2d::recordCanvas(const scene::SubModel *model, gfx::RenderPass *renderPass, gfx::CommandBuffer *commands, uint32_t subpass) {
    if (_canvasProxies.empty()) return false;
    const auto entry = _canvasProxies.find(model);
    if (entry == _canvasProxies.end()) return false;
    const auto &batches = entry->second->getBatches();
    const auto dsFormat = renderPass->getDepthStencilAttachment().format;
    if (batches.size() <= 1
        || dsFormat >= gfx::Format::COUNT
        || !gfx::GFX_FORMAT_INFOS[static_cast<uint32_t>(dsFormat)].hasStencil) {
        return true;
    }
    const auto &subpasses = renderPass->getSubpasses();
    if (!subpasses.empty() && subpasses[subpass].depthStencil == gfx::INVALID_BINDING) return true;
    auto *markerPass = model->getPass(0);
    for (size_t b = 0; b < batches.size(); ++b) {
        if (b == 1) {
            // The first collected batch cleared the outer stencil bit. Stamp the Canvas bounds.
            auto *ia = model->getInputAssembler();
            auto *pso = pipeline::PipelineStateManager::getOrCreatePipelineState(markerPass, model->getShader(0), ia, renderPass, subpass);
            commands->bindPipelineState(pso);
            commands->bindDescriptorSet(pipeline::materialSet, markerPass->getDescriptorSet());
            commands->bindDescriptorSet(pipeline::localSet, model->getDescriptorSet());
            commands->bindInputAssembler(ia);
            commands->draw(ia);
        }
        auto *batch = batches[b];
        if (b > 0 && !batch->getVisFlags()) continue;
        auto *ia = batch->getInputAssembler();
        const auto &passes = batch->getPasses();
        const auto &shaders = batch->getShaders();
        for (size_t i = 0; i < shaders.size(); ++i) {
            const scene::Pass *pass = passes[i];
            if (b > 0 && (pass->getPhaseID() != markerPass->getPhaseID()
                || pass->getPhase() != markerPass->getPhase()
                || pass->getPassID() != markerPass->getPassID())) {
                continue;
            }
            auto *pso = pipeline::PipelineStateManager::getOrCreatePipelineState(pass, shaders[i], ia, renderPass, subpass);
            commands->bindPipelineState(pso);
            commands->bindDescriptorSet(pipeline::materialSet, pass->getDescriptorSet());
            commands->bindDescriptorSet(pipeline::localSet, batch->getDescriptorSet());
            commands->bindInputAssembler(ia);
            commands->draw(batch->getDrawInfo());
        }
    }
    return true;
}

#endif

#if CC_USE_WORLD_UI_RT
gfx::DescriptorSetLayout* Batcher2d::getWorldUISetLayout(scene::Pass* reference) { // NOLINT(readability-convert-member-functions-to-static)
    return reference->getPipelineLayout()->getSetLayouts()[pipeline::globalSet];
}

void Batcher2d::bindWorldUIBuffers(scene::Pass* reference, gfx::DescriptorSet* descriptors, gfx::Buffer* globals, gfx::Buffer* view) { // NOLINT(readability-convert-member-functions-to-static)
    for (const auto& block : reference->getShaderVariant()->getBlocks()) {
        if (block.set != pipeline::globalSet) continue;
        if (block.name == "CCCamera") descriptors->bindBuffer(block.binding, view);
        if (block.name == "CCGlobal") descriptors->bindBuffer(block.binding, globals);
    }
    descriptors->update();
}

void Batcher2d::drawWorldUIBatches(scene::RenderScene* content, scene::Pass* reference, gfx::RenderPass* renderPass, gfx::CommandBuffer* commands) { // NOLINT(readability-convert-member-functions-to-static)
    for (auto* batch : content->getBatches()) {
        if (!batch->getVisFlags()) continue;
        auto* ia = batch->getInputAssembler();
        const auto& passes = batch->getPasses();
        const auto& shaders = batch->getShaders();
        for (size_t i = 0; i < shaders.size(); ++i) {
            const scene::Pass* pass = passes[i];
            if (pass->getPhaseID() != reference->getPhaseID()
                || pass->getPhase() != reference->getPhase()
                || pass->getPassID() != reference->getPassID()) continue;
            auto* pso = pipeline::PipelineStateManager::getOrCreatePipelineState(pass, shaders[i], ia, renderPass);
            commands->bindPipelineState(pso);
            commands->bindDescriptorSet(pipeline::materialSet, pass->getDescriptorSet());
            commands->bindDescriptorSet(pipeline::localSet, batch->getDescriptorSet());
            commands->bindInputAssembler(ia);
            commands->draw(batch->getDrawInfo());
        }
    }
}
#endif

#if CC_USE_WORLD_UI
void Batcher2d::setRootRenderScene(Node* root, scene::RenderScene* scene) {
    if (scene) {
        _worldRootScenes[root] = scene;
    } else {
        _worldRootScenes.erase(root);
    }
}
#endif

void Batcher2d::syncRootNodesToNative(ccstd::vector<Node*>&& rootNodes) {
    _rootNodeArr = std::move(rootNodes);
}

void Batcher2d::fillBuffersAndMergeBatches() {
    size_t index = 0;
    for (auto* rootNode : _rootNodeArr) {
        // _batches will add by generateBatch
#if CC_USE_WORLD_UI_DIRECT
        const bool clipped = _worldRootScenes.count(rootNode) != 0;
        // walk() filters hidden subtrees, but the root stencil clear precedes walk().
        if (clipped && !rootNode->isVisibleInHierarchy()) {
            continue;
        }
        _stencilManager->setWorldSpace(clipped);
        if (clipped) {
            insertMaskClear(rootNode, StencilStage::CLEAR);
            _stencilManager->enableMask();
        }
#endif
        walk(rootNode, 1, false);

        if (ENABLE_SORTING_2D && sorting2DCount > 0) {
            flushRecordedUIRenderers();
        }

        generateBatch(_currEntity, _currDrawInfo);
        resetRenderStates();
#if CC_USE_WORLD_UI_DIRECT
        if (clipped) _stencilManager->exitMask();
#endif

        auto* scene = rootNode->getScene()->getRenderScene();
#if CC_USE_WORLD_UI
        const auto dest = _worldRootScenes.find(rootNode);
        if (dest != _worldRootScenes.end()) scene = dest->second;
#endif
        size_t const count = _batches.size();
        for (size_t i = index; i < count; i++) {
            scene->addBatch(_batches.at(i));
        }
        index = count;
    }
#if CC_USE_WORLD_UI_DIRECT
    _stencilManager->setWorldSpace(false);
#endif
}

void Batcher2d::handleUIRenderer(RenderEntity* entity) { // NOLINT(misc-no-recursion)
    auto* node = entity->getNode();
    uint32_t size = entity->getRenderDrawInfosSize();
    for (uint32_t i = 0; i < size; i++) {
        auto* drawInfo = entity->getRenderDrawInfoAt(i);
        handleDrawInfo(entity, drawInfo, node);
    }
    // All draw infos must see the previous version until their vertices are updated.
    if (node && size > 0) {
        entity->_lastTransformVersion = node->getFlagChangedVersion();
    }
    entity->setVBColorDirty(false);
}

int32_t Batcher2d::recordUIRenderer(RenderEntity* entity) {
    if (!ENABLE_SORTING_2D) return -1;
    auto& queue = getRecordedRendererInfoQueue();
    auto& info = queue.emplace_back();
    info.renderEntity = entity;
    return static_cast<int32_t>(queue.size() - 1);
}

void Batcher2d::flushRecordedUIRenderers() { // NOLINT(misc-no-recursion)
    if (!ENABLE_SORTING_2D) return;
    auto& queue = getRecordedRendererInfoQueue();
    if (queue.empty()) return;

    std::stable_sort(queue.begin(), queue.end(), [](const auto& a, const auto& b) {
        return a.renderEntity->getPriority() < b.renderEntity->getPriority();
    });

    for (const auto& info : queue) {
        auto* entity = info.renderEntity;
        if (entity) {
            handleUIRenderer(entity);
        }
    }
    queue.clear();
}

void Batcher2d::walk(Node* node, float parentOpacity, bool parentColorDirty) { // NOLINT(misc-no-recursion)
    if (!node->isActiveInHierarchy()) {
        return;
    }
    if (!node->isVisibleInHierarchy()) {
        if (parentColorDirty) {
            node->_setColorDirty(true);
        }
        return;
    }
    bool breakWalk = false;
    auto* entity = static_cast<RenderEntity*>(node->getUserData());

    const bool isCurrentColorDirty = node->_isColorDirty() || parentColorDirty;
    const float localOpacity = node->_getLocalOpacity();
    // Keep the same logic as which in batcher-2d.ts
    const float finalOpacity = parentOpacity * localOpacity * (entity ? entity->getColorAlpha() : 1.F);
    node->_setFinalOpacity(finalOpacity);

    const bool visible = math::isNotEqualF(finalOpacity, 0);

    if (entity) {
        if (!visible) {
            breakWalk = true;
        } else if (entity->isEnabled()) {
            if (isCurrentColorDirty) {
                entity->setOpacity(finalOpacity);
                entity->setVBColorDirty(true);
            }

            if (ENABLE_SORTING_2D && sorting2DCount > 0) {
                if (entity->getIsMask()) {
                    flushRecordedUIRenderers();

                    generateBatch(_currEntity, _currDrawInfo);
                    resetRenderStates();
                }
                recordUIRenderer(entity);
            } else {
                handleUIRenderer(entity);
            }
        }

        if (entity->getRenderEntityType() == RenderEntityType::CROSSED) {
            breakWalk = true;
        }
    }

    if (!breakWalk) {
        const auto& children = node->getChildren();
        float thisOpacity = (entity && entity->isEnabled()) ? entity->getOpacity() : finalOpacity;
        for (const auto& child : children) {
            // we should find parent opacity recursively upwards if it doesn't have an entity.
            walk(child, thisOpacity, isCurrentColorDirty);
        }
    }

    if (isCurrentColorDirty) {
        node->_setColorDirty(false);
    }

    // post assembler
    if (entity && entity->isEnabled()) {
        if (ENABLE_SORTING_2D && sorting2DCount > 0) {
            if (visible && entity->getIsMask()) {
                flushRecordedUIRenderers();
            }
        }

        if (visible && _stencilManager->getMaskStackSize() > 0) {
            handlePostRender(entity);
        }
    }
}

void Batcher2d::handlePostRender(RenderEntity* entity) {
    bool isMask = entity->getIsMask();
    if (isMask) {
        generateBatch(_currEntity, _currDrawInfo);
        resetRenderStates();
        _stencilManager->exitMask();
    }
}

CC_FORCE_INLINE void Batcher2d::handleComponentDraw(RenderEntity* entity, RenderDrawInfo* drawInfo, Node* node) {
    ccstd::hash_t dataHash = drawInfo->getDataHash();
    if (drawInfo->getIsMeshBuffer()) {
        dataHash = 0;
    }

    // may slow
    bool isMask = entity->getIsMask();
    if (isMask) {
        // Mask subComp
        insertMaskBatch(entity);
    } else {
        entity->setEnumStencilStage(_stencilManager->getStencilStage());
    }
    auto tempStage = static_cast<StencilStage>(entity->getStencilStage());

    if (_currHash != dataHash || dataHash == 0 || _currMaterial != drawInfo->getMaterial() || _currStencilStage != tempStage) {
        // Generate a batch if not batching
        generateBatch(_currEntity, _currDrawInfo);

        if (!drawInfo->getIsMeshBuffer()) {
            UIMeshBuffer* buffer = drawInfo->getMeshBuffer();
            if (_currMeshBuffer != buffer) {
                _currMeshBuffer = buffer;
                _indexStart = _currMeshBuffer->getIndexOffset();
            }
        }
        _currHash = dataHash;
        _currMaterial = drawInfo->getMaterial();
        _currStencilStage = tempStage;
        _currLayer = entity->getNode()->getLayer();
        _currEntity = entity;
        _currDrawInfo = drawInfo;

        _currTexture = drawInfo->getTexture();
        _currSampler = drawInfo->getSampler();
        if (_currSampler == nullptr) {
            _currSamplerHash = 0;
        } else {
            _currSamplerHash = _currSampler->getHash();
        }
    }

    if (!drawInfo->getIsMeshBuffer()) {
        if (!drawInfo->isVertexPositionInWorld()) {
            // A world matrix read while hidden can clear the dirty flags before the next draw.
            if (node->getChangedFlags() || node->isTransformDirty() || drawInfo->getVertDirty() ||
                entity->_lastTransformVersion != node->getFlagChangedVersion()) {
                fillVertexBuffers(entity, drawInfo);
                drawInfo->setVertDirty(false);
            }
        }

        if (entity->getVBColorDirty()) {
            switch (entity->getFillColorType()) {
                case FillColorType::COLOR: {
                    fillColor(entity, drawInfo);
                    break;
                }
                case FillColorType::VERTEX: {
                    // Use vertex color directly, so do nothing here.
                    break;
                }
                default:
                    break;
            }
        }

        fillIndexBuffers(drawInfo);
    }

    if (isMask) {
        _stencilManager->enableMask();
    }
}

CC_FORCE_INLINE void Batcher2d::handleModelDraw(RenderEntity* entity, RenderDrawInfo* drawInfo) {
    generateBatch(_currEntity, _currDrawInfo);
    resetRenderStates();

    // stencil stage
    gfx::DepthStencilState* depthStencil = nullptr;
    ccstd::hash_t dssHash = 0;
    Material* renderMat = drawInfo->getMaterial();

    bool isMask = entity->getIsMask();
    if (isMask) {
        // Mask Comp
        insertMaskBatch(entity);
    } else {
        entity->setEnumStencilStage(_stencilManager->getStencilStage());
    }

    StencilStage entityStage = entity->getEnumStencilStage();
    depthStencil = _stencilManager->getDepthStencilState(entityStage, renderMat);
    dssHash = _stencilManager->getStencilHash(entityStage);

    // Model
    auto* model = drawInfo->getModel();
    if (model == nullptr) return;
    auto stamp = CC_CURRENT_ENGINE()->getTotalFrames();
    model->updateTransform(stamp);
    model->updateUBOs(stamp);

    const auto& subModelList = model->getSubModels();
    for (const auto& submodel : subModelList) {
        auto* curdrawBatch = _drawBatchPool.alloc();
        curdrawBatch->setVisFlags(entity->getNode()->getLayer());
        curdrawBatch->setModel(model);
        curdrawBatch->setInputAssembler(submodel->getInputAssembler());
        curdrawBatch->setDescriptorSet(submodel->getDescriptorSet());

        curdrawBatch->fillPass(renderMat, depthStencil, dssHash, &(submodel->getPatches()));
        _batches.push_back(curdrawBatch);
    }

    if (isMask) {
        _stencilManager->enableMask();
    }
}

CC_FORCE_INLINE void Batcher2d::handleMiddlewareDraw(RenderEntity* entity, RenderDrawInfo* drawInfo) {
    auto layer = entity->getNode()->getLayer();
    Material* material = drawInfo->getMaterial();
    auto* texture = drawInfo->getTexture();
    auto* sampler = drawInfo->getSampler();
    auto* meshBuffer = drawInfo->getMeshBuffer();

    // check for merge draw
    auto enableBatch = !entity->getUseLocal();
    if (enableBatch && _currTexture == texture && _currMeshBuffer == meshBuffer && !_currEntity->getUseLocal() && material->getHash() == _currMaterial->getHash() && drawInfo->getIndexOffset() == _currDrawInfo->getIndexOffset() + _currMiddlewareIbCount && layer == _currLayer) {
        _currMiddlewareIbCount += drawInfo->getIbCount();
    } else {
        generateBatch(_currEntity, _currDrawInfo);
        _currMiddlewareIbCount = drawInfo->getIbCount();
        _currLayer = layer;
        _currMaterial = material;
        _currTexture = texture;
        _currMeshBuffer = meshBuffer;
        _currEntity = entity;
        _currDrawInfo = drawInfo;
        _currHash = 0;
    }
}

CC_FORCE_INLINE void Batcher2d::handleSubNode(RenderEntity* entity, RenderDrawInfo* drawInfo) { // NOLINT
    auto* subNode = drawInfo->getSubNode();
    if (subNode) {
        walk(subNode, entity->getOpacity(), false);
    }
}

CC_FORCE_INLINE void Batcher2d::handleDrawInfo(RenderEntity* entity, RenderDrawInfo* drawInfo, Node* node) { // NOLINT(misc-no-recursion)
    CC_ASSERT(entity);
    CC_ASSERT(drawInfo);
    RenderDrawInfoType drawInfoType = drawInfo->getEnumDrawInfoType();

    switch (drawInfoType) {
        case RenderDrawInfoType::COMP:
            handleComponentDraw(entity, drawInfo, node);
            break;
        case RenderDrawInfoType::MODEL:
            handleModelDraw(entity, drawInfo);
            break;
        case RenderDrawInfoType::MIDDLEWARE:
            handleMiddlewareDraw(entity, drawInfo);
            break;
        case RenderDrawInfoType::SUB_NODE:
            handleSubNode(entity, drawInfo);
            break;
        default:
            break;
    }
}

void Batcher2d::generateBatch(RenderEntity* entity, RenderDrawInfo* drawInfo) {
    if (drawInfo == nullptr) {
        return;
    }
    if (drawInfo->getEnumDrawInfoType() == RenderDrawInfoType::MIDDLEWARE) {
        generateBatchForMiddleware(entity, drawInfo);
        return;
    }
    if (_currMaterial == nullptr) {
        return;
    }
    gfx::InputAssembler* ia = nullptr;

    uint32_t indexOffset = 0;
    uint32_t indexCount = 0;
    if (drawInfo->getIsMeshBuffer()) {
        // Todo MeshBuffer RenderData
        ia = drawInfo->requestIA(getDevice());
        indexOffset = drawInfo->getIndexOffset();
        indexCount = drawInfo->getIbCount();
        _meshRenderDrawInfo.emplace_back(drawInfo);
    } else {
        UIMeshBuffer* currMeshBuffer = drawInfo->getMeshBuffer();
        if (currMeshBuffer == nullptr || currMeshBuffer->getIndexOffset() <= _indexStart) {
            _currMeshBuffer = nullptr;
            return;
        }

        currMeshBuffer->setDirty(true);

        ia = currMeshBuffer->requireFreeIA(getDevice());
        indexCount = currMeshBuffer->getIndexOffset() - _indexStart;
        if (ia == nullptr) {
            _currMeshBuffer = nullptr;
            return;
        }
        indexOffset = _indexStart;
        _indexStart = currMeshBuffer->getIndexOffset();
    }

    _currMeshBuffer = nullptr;

    // stencilStage
    gfx::DepthStencilState* depthStencil = nullptr;
    ccstd::hash_t dssHash = 0;
    StencilStage entityStage = entity->getEnumStencilStage();
    depthStencil = _stencilManager->getDepthStencilState(entityStage, _currMaterial);
    dssHash = _stencilManager->getStencilHash(entityStage);

    auto* curdrawBatch = _drawBatchPool.alloc();
    curdrawBatch->setVisFlags(_currLayer);
    curdrawBatch->setInputAssembler(ia);
    curdrawBatch->setFirstIndex(indexOffset);
    curdrawBatch->setIndexCount(indexCount);
    curdrawBatch->fillPass(_currMaterial, depthStencil, dssHash);
    const auto& passes = curdrawBatch->getPasses();
    if (!passes.empty()) {
        const auto& pass = passes.at(0);
        if (entity->getUseLocal()) {
            drawInfo->updateLocalDescriptorSet(entity->getRenderTransform(), pass->getLocalSetLayout());
            curdrawBatch->setDescriptorSet(drawInfo->getLocalDes());
        } else {
            curdrawBatch->setDescriptorSet(getDescriptorSet(_currTexture, _currSampler, pass->getLocalSetLayout()));
        }
        _batches.push_back(curdrawBatch);
    }
}

void Batcher2d::generateBatchForMiddleware(RenderEntity* entity, RenderDrawInfo* drawInfo) {
    auto layer = entity->getNode()->getLayer();
    auto* material = drawInfo->getMaterial();
    auto* texture = drawInfo->getTexture();
    auto* sampler = drawInfo->getSampler();
    auto* meshBuffer = drawInfo->getMeshBuffer();
    // set meshbuffer offset
    auto indexOffset = drawInfo->getIndexOffset();
    auto indexCount = _currMiddlewareIbCount;
    indexOffset += indexCount;
    if (meshBuffer->getIndexOffset() < indexOffset) {
        meshBuffer->setIndexOffset(indexOffset);
    }

    meshBuffer->setDirty(true);
    gfx::InputAssembler* ia = meshBuffer->requireFreeIA(getDevice());

    // stencilstage
    auto stencilStage = _stencilManager->getStencilStage();
    gfx::DepthStencilState* depthStencil = _stencilManager->getDepthStencilState(stencilStage, material);
    ccstd::hash_t dssHash = _stencilManager->getStencilHash(stencilStage);

    auto* curdrawBatch = _drawBatchPool.alloc();
    curdrawBatch->setVisFlags(_currLayer);
    curdrawBatch->setInputAssembler(ia);
    curdrawBatch->setFirstIndex(drawInfo->getIndexOffset());
    curdrawBatch->setIndexCount(indexCount);
    curdrawBatch->fillPass(material, depthStencil, dssHash);
    const auto& pass = curdrawBatch->getPasses().at(0);
    if (entity->getUseLocal()) {
        drawInfo->updateLocalDescriptorSet(entity->getNode(), pass->getLocalSetLayout());
        curdrawBatch->setDescriptorSet(drawInfo->getLocalDes());
    } else {
        curdrawBatch->setDescriptorSet(getDescriptorSet(texture, sampler, pass->getLocalSetLayout()));
    }
    _batches.push_back(curdrawBatch);

    // make sure next generateBatch return.
    resetRenderStates();
    _currMeshBuffer = nullptr;
}

void Batcher2d::resetRenderStates() {
    _currMaterial = nullptr;
    _currTexture = nullptr;
    _currSampler = nullptr;
    _currSamplerHash = 0;
    _currLayer = 0;
    _currEntity = nullptr;
    _currMiddlewareIbCount = 0;
    _currDrawInfo = nullptr;
    _currHash = 0;
    _currMeshBuffer = nullptr;
    _currStencilStage = StencilStage::DISABLED;
}

gfx::DescriptorSet* Batcher2d::getDescriptorSet(gfx::Texture* texture, gfx::Sampler* sampler, const gfx::DescriptorSetLayout* dsLayout) {
    ccstd::hash_t hash = 2;
    size_t textureHash;
    if (texture != nullptr) {
        textureHash = boost::hash_value(texture);
        ccstd::hash_combine(hash, textureHash);
    }
    if (sampler != nullptr) {
        ccstd::hash_combine(hash, sampler->getHash());
    }
    auto iter = _descriptorSetCache.find(hash);
    if (iter != _descriptorSetCache.end()) {
        if (texture != nullptr && sampler != nullptr) {
            iter->second->bindTexture(static_cast<uint32_t>(pipeline::ModelLocalBindings::SAMPLER_SPRITE), texture);
            iter->second->bindSampler(static_cast<uint32_t>(pipeline::ModelLocalBindings::SAMPLER_SPRITE), sampler);
        }
        iter->second->forceUpdate();
        return iter->second;
    }
    _dsInfo.layout = dsLayout;
    auto* ds = getDevice()->createDescriptorSet(_dsInfo);

    if (texture != nullptr && sampler != nullptr) {
        ds->bindTexture(static_cast<uint32_t>(pipeline::ModelLocalBindings::SAMPLER_SPRITE), texture);
        ds->bindSampler(static_cast<uint32_t>(pipeline::ModelLocalBindings::SAMPLER_SPRITE), sampler);
    }
    ds->update();
    _descriptorSetCache.emplace(hash, ds);

    return ds;
}

void Batcher2d::releaseDescriptorSetCache(gfx::Texture* texture, gfx::Sampler* sampler) {
    ccstd::hash_t hash = 2;
    size_t textureHash;
    if (texture != nullptr) {
        textureHash = boost::hash_value(texture);
        ccstd::hash_combine(hash, textureHash);
    }
    if (sampler != nullptr) {
        ccstd::hash_combine(hash, sampler->getHash());
    }
    auto iter = _descriptorSetCache.find(hash);
    if (iter != _descriptorSetCache.end()) {
        delete iter->second;
        _descriptorSetCache.erase(hash);
    }
}

bool Batcher2d::initialize() {
    _isInit = true;
    return _isInit;
}

void Batcher2d::update() {
    fillBuffersAndMergeBatches();
    resetRenderStates();
}

void Batcher2d::uploadBuffers() {
    if (_batches.empty()) {
        return;
    }

    for (auto& meshRenderData : _meshRenderDrawInfo) {
        meshRenderData->uploadBuffers();
    }

    for (auto& map : _meshBuffersMap) {
        for (auto& buffer : map.second) {
            buffer->uploadBuffers();
        }
    }
    updateDescriptorSet();
}

void Batcher2d::reset() {
    for (auto& batch : _batches) {
        batch->clear();
        _drawBatchPool.free(batch);
    }
    _batches.clear();

    for (auto& meshRenderData : _meshRenderDrawInfo) {
        meshRenderData->resetMeshIA();
    }
    _meshRenderDrawInfo.clear();

    // Middleware can append indices even if no batches reach uploadBuffers().
    for (auto& map : _meshBuffersMap) {
        for (auto& buffer : map.second) {
            if (buffer) {
                buffer->reset();
                buffer->resetIA();
            }
        }
    }
    // meshBuffer cannot clear because it is not transported at every frame.

    _currMeshBuffer = nullptr;
    _indexStart = 0;
    _currHash = 0;
    _currLayer = 0;
    _currMaterial = nullptr;
    _currTexture = nullptr;
    _currSampler = nullptr;

    // stencilManager
    _stencilManager->setMaskStackSize(0);
    _stencilManager->setStencilStage(static_cast<uint32_t>(StencilStage::DISABLED));
}

// Direct also clears the Canvas boundary, which has no RenderEntity.
// Other builds emit the clear directly in the ordinary Mask batch.
#if CC_USE_WORLD_UI_DIRECT
void Batcher2d::insertMaskBatch(RenderEntity* entity) {
    insertMaskClear(entity->getNode(), _stencilManager->clear(entity));
    _stencilManager->enterLevel(entity);
}

void Batcher2d::insertMaskClear(Node* node, StencilStage stage) {
    const auto getNode = [node]() { return node; };
#else
void Batcher2d::insertMaskBatch(RenderEntity* entity) {
    const auto getNode = [entity]() { return entity->getNode(); };
#endif
    generateBatch(_currEntity, _currDrawInfo);
    resetRenderStates();
    createClearModel();
    _maskClearModel->setNode(getNode());
    _maskClearModel->setTransform(getNode());
    _stencilManager->pushMask();
#if !CC_USE_WORLD_UI_DIRECT
    const auto stage = _stencilManager->clear(entity);
#endif

    gfx::DepthStencilState* depthStencil = nullptr;
    ccstd::hash_t dssHash = 0;
    if (_maskClearMtl != nullptr) {
        depthStencil = _stencilManager->getDepthStencilState(stage, _maskClearMtl);
        dssHash = _stencilManager->getStencilHash(stage);
    }

    // Model
    if (_maskClearModel == nullptr) return;
    auto stamp = CC_CURRENT_ENGINE()->getTotalFrames();
    _maskClearModel->updateTransform(stamp);
    _maskClearModel->updateUBOs(stamp);

    const auto& subModelList = _maskClearModel->getSubModels();
    for (const auto& submodel : subModelList) {
        auto* curdrawBatch = _drawBatchPool.alloc();
        curdrawBatch->setVisFlags(getNode()->getLayer());
        curdrawBatch->setModel(_maskClearModel);
        curdrawBatch->setInputAssembler(submodel->getInputAssembler());
        curdrawBatch->setDescriptorSet(submodel->getDescriptorSet());

        curdrawBatch->fillPass(_maskClearMtl, depthStencil, dssHash, &(submodel->getPatches()));
        _batches.push_back(curdrawBatch);
    }

#if !CC_USE_WORLD_UI_DIRECT
    _stencilManager->enterLevel(entity);
#endif
}

void Batcher2d::createClearModel() {
    if (_maskClearModel == nullptr) {
        _maskClearMtl = BuiltinResMgr::getInstance()->get<Material>(ccstd::string("default-clear-stencil"));

        _maskClearModel = Root::getInstance()->createModel<scene::Model>();
        uint32_t stride = 12; // vfmt

        auto* vertexBuffer = _device->createBuffer({
            gfx::BufferUsageBit::VERTEX | gfx::BufferUsageBit::TRANSFER_DST,
            gfx::MemoryUsageBit::DEVICE,
            4 * stride,
            stride,
        });
        const float vertices[] = {-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0};
        vertexBuffer->update(vertices);
        auto* indexBuffer = _device->createBuffer({
            gfx::BufferUsageBit::INDEX | gfx::BufferUsageBit::TRANSFER_DST,
            gfx::MemoryUsageBit::DEVICE,
            6 * sizeof(uint16_t),
            sizeof(uint16_t),
        });
        const uint16_t indices[] = {0, 2, 1, 2, 1, 3};
        indexBuffer->update(indices);

        gfx::BufferList vbReference;
        vbReference.emplace_back(vertexBuffer);
        _maskModelMesh = ccnew RenderingSubMesh(vbReference, _maskAttributes, _primitiveMode, indexBuffer);
        _maskModelMesh->setSubMeshIdx(0);

        _maskClearModel->initSubModel(0, _maskModelMesh, _maskClearMtl);
    }
}

void Batcher2d::setSorting2DCount(int32_t v) {
    sorting2DCount = v;
}

} // namespace cc
