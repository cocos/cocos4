
/****************************************************************************
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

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

#include "LightProbe.h"
#include <algorithm>
#include <cmath>
#include <iterator>
#include <limits>
#include "PolynomialSolver.h"
#include "core/Root.h"
#include "core/scene-graph/Node.h"
#include "core/scene-graph/Scene.h"
#include "math/Math.h"
#include "math/Utils.h"
#include "renderer/pipeline/custom/RenderInterfaceTypes.h"

namespace cc {
namespace gi {

namespace {

bool normalizeInteriorWeights(Vec4 &weights) {
    const float values[] = {weights.x, weights.y, weights.z, weights.w};
    if (!std::all_of(std::begin(values), std::end(values), [](float value) {
            constexpr auto epsilon = static_cast<float>(mathutils::EPSILON);
            return value >= -epsilon && value <= 1.0F + epsilon;
        })) {
        return false;
    }
    weights.set(std::clamp(weights.x, 0.0F, 1.0F), std::clamp(weights.y, 0.0F, 1.0F),
                std::clamp(weights.z, 0.0F, 1.0F), std::clamp(weights.w, 0.0F, 1.0F));
    const float sum = weights.x + weights.y + weights.z + weights.w;
    weights *= 1.0F / sum;
    return true;
}

} // namespace

void LightProbesData::onTopologyChanged() {
    _runtimeCoefficients.clear();
    ++_topologyRevision;
    ++_revision;
}

void LightProbesData::updateProbes(ccstd::vector<Vec3> &points) {
    _probes.clear();

    auto pointCount = points.size();
    _probes.reserve(pointCount);
    for (auto i = 0; i < pointCount; i++) {
        _probes.emplace_back(points[i]);
    }
    onTopologyChanged();
}

void LightProbesData::updateTetrahedrons() {
    Delaunay delaunay(_probes);
    _tetrahedrons = delaunay.build();
    ++_topologyRevision;
    ++_revision;
}

bool LightProbesData::setRuntimeCoefficients(const float *values, size_t count) {
    const auto coefficientCount = _probes.size() * SH::getBasisCount();
    if (empty() || !values || count != coefficientCount * 3 ||
        !std::all_of(values, values + count, [](float value) { return std::isfinite(value); })) {
        return false;
    }

    _runtimeCoefficients.resize(coefficientCount);
    for (auto &coefficient : _runtimeCoefficients) {
        coefficient.set(values[0], values[1], values[2]);
        values += 3;
    }
    ++_revision;
    return true;
}

void LightProbesData::clearRuntimeCoefficients() {
    if (!_runtimeCoefficients.empty()) {
        _runtimeCoefficients.clear();
        ++_revision;
    }
}

bool LightProbesData::getInterpolationSHCoefficients(int32_t tetIndex, const Vec4 &weights, ccstd::vector<Vec3> &coefficients) const {
    const bool runtime = hasRuntimeCoefficients();
    if (tetIndex < 0 || static_cast<size_t>(tetIndex) >= _tetrahedrons.size() || (!runtime && !hasCoefficients())) {
        return false;
    }

    const auto length = SH::getBasisCount();
    coefficients.resize(length);

    const auto &tetrahedron = _tetrahedrons[tetIndex];
    const auto getCoefficients = [this, runtime, length](int32_t index) {
        return runtime ? _runtimeCoefficients.data() + index * length : _probes[index].coefficients.data();
    };
    const auto *c0 = getCoefficients(tetrahedron.vertex0);
    const auto *c1 = getCoefficients(tetrahedron.vertex1);
    const auto *c2 = getCoefficients(tetrahedron.vertex2);

    if (tetrahedron.vertex3 >= 0) {
        const auto *c3 = getCoefficients(tetrahedron.vertex3);

        for (auto i = 0; i < length; i++) {
            coefficients[i] = c0[i] * weights.x + c1[i] * weights.y + c2[i] * weights.z + c3[i] * weights.w;
        }
    } else {
        for (auto i = 0; i < length; i++) {
            coefficients[i] = c0[i] * weights.x + c1[i] * weights.y + c2[i] * weights.z;
        }
    }

    return true;
}

int32_t LightProbesData::getInterpolationWeights(const Vec3 &position, int32_t tetIndex, Vec4 &weights) const {
    const auto tetrahedronCount = _tetrahedrons.size();
    const bool runtime = hasRuntimeCoefficients();
    if (tetIndex < 0 || static_cast<size_t>(tetIndex) >= tetrahedronCount) {
        tetIndex = 0;
    }

    int32_t lastIndex = -1;
    int32_t nextIndex = -1;

    for (size_t i = 0; i < tetrahedronCount; ++i) {
        if (tetIndex < 0 || static_cast<size_t>(tetIndex) >= tetrahedronCount) break;
        const auto &tetrahedron = _tetrahedrons[tetIndex];
        if (runtime && tetrahedron.vertex3 < 0) break;
        getBarycentricCoord(position, tetrahedron, weights);
        const bool inside = runtime ? normalizeInteriorWeights(weights)
                                    : weights.x >= 0.0F && weights.y >= 0.0F && weights.z >= 0.0F && weights.w >= 0.0F;
        if (inside) {
            return tetIndex;
        }

        if (weights.x < weights.y && weights.x < weights.z && weights.x < weights.w) {
            nextIndex = tetrahedron.neighbours[0];
        } else if (weights.y < weights.z && weights.y < weights.w) {
            nextIndex = tetrahedron.neighbours[1];
        } else if (weights.z < weights.w) {
            nextIndex = tetrahedron.neighbours[2];
        } else {
            nextIndex = tetrahedron.neighbours[3];
        }

        // return directly due to numerical precision error
        if (lastIndex == nextIndex) {
            break;
        }

        lastIndex = tetIndex;
        tetIndex = nextIndex;
    }

    if (!runtime) return tetIndex;

    for (size_t i = 0; i < tetrahedronCount; ++i) {
        const auto &tetrahedron = _tetrahedrons[i];
        if (tetrahedron.vertex3 < 0) continue;
        getTetrahedronBarycentricCoord(position, tetrahedron, weights);
        if (normalizeInteriorWeights(weights)) return static_cast<int32_t>(i);
    }

    return getClosestHullWeights(position, weights);
}

int32_t LightProbesData::getClosestHullWeights(const Vec3 &position, Vec4 &weights) const {
    int32_t closest = -1;
    float distance = std::numeric_limits<float>::infinity();
    for (size_t i = 0; i < _tetrahedrons.size(); ++i) {
        const auto &cell = _tetrahedrons[i];
        if (cell.vertex3 >= 0) continue;
        const Vec3 points[] = {_probes[cell.vertex0].position, _probes[cell.vertex1].position, _probes[cell.vertex2].position};
        const Vec3 planar = getTriangleBarycentricCoord(points[0], points[1], points[2], position);
        // Learned probes clamp to the convex hull instead of using baked outer-cell extrapolation.
        if (planar.x >= 0.0F && planar.y >= 0.0F && planar.z >= 0.0F && planar.lengthSquared() > 0.0F) {
            const Vec3 projected = points[0] * planar.x + points[1] * planar.y + points[2] * planar.z;
            const float candidate = position.distanceSquared(projected);
            if (candidate < distance) {
                closest = static_cast<int32_t>(i);
                distance = candidate;
                weights.set(planar.x, planar.y, planar.z, 0.0F);
            }
            continue;
        }

        for (size_t j = 0; j < 3; ++j) {
            const size_t k = (j + 1) % 3;
            const Vec3 edge = points[k] - points[j];
            const float edgeLength = edge.lengthSquared();
            const float t = edgeLength > 0.0F ? std::clamp(Vec3::dot(position - points[j], edge) / edgeLength, 0.0F, 1.0F) : 0.0F;
            const float candidate = position.distanceSquared(points[j] + edge * t);
            if (candidate < distance) {
                closest = static_cast<int32_t>(i);
                distance = candidate;
                float barycentric[3] = {0.0F, 0.0F, 0.0F};
                barycentric[j] = 1.0F - t;
                barycentric[k] = t;
                weights.set(barycentric[0], barycentric[1], barycentric[2], 0.0F);
            }
        }
    }
    return closest;
}

Vec3 LightProbesData::getTriangleBarycentricCoord(const Vec3 &p0, const Vec3 &p1, const Vec3 &p2, const Vec3 &position) {
    Vec3 normal;
    Vec3::cross(p1 - p0, p2 - p0, &normal);

    if (normal.lengthSquared() <= mathutils::EPSILON) {
        return Vec3(0.0F, 0.0F, 0.0F);
    }

    const Vec3 n = normal.getNormalized();
    const float area012Inv = 1.0F / (n.dot(normal));

    Vec3 crossP12;
    Vec3::cross(p1 - position, p2 - position, &crossP12);
    const float areaP12 = n.dot(crossP12);
    const float alpha = areaP12 * area012Inv;

    Vec3 crossP20;
    Vec3::cross(p2 - position, p0 - position, &crossP20);
    const float areaP20 = n.dot(crossP20);
    const float beta = areaP20 * area012Inv;

    return Vec3(alpha, beta, 1.0F - alpha - beta);
}

void LightProbesData::getBarycentricCoord(const Vec3 &position, const Tetrahedron &tetrahedron, Vec4 &weights) const {
    if (tetrahedron.vertex3 >= 0) {
        getTetrahedronBarycentricCoord(position, tetrahedron, weights);
    } else {
        getOuterCellBarycentricCoord(position, tetrahedron, weights);
    }
}

void LightProbesData::getTetrahedronBarycentricCoord(const Vec3 &position, const Tetrahedron &tetrahedron, Vec4 &weights) const {
    Vec3 result = position - _probes[tetrahedron.vertex3].position;
    result.transformMat3(result, tetrahedron.matrix);

    weights.set(result.x, result.y, result.z, 1.0F - result.x - result.y - result.z);
}

void LightProbesData::getOuterCellBarycentricCoord(const Vec3 &position, const Tetrahedron &tetrahedron, Vec4 &weights) const {
    const auto &p0 = _probes[tetrahedron.vertex0].position;
    const auto &p1 = _probes[tetrahedron.vertex1].position;
    const auto &p2 = _probes[tetrahedron.vertex2].position;

    Vec3 normal;
    const auto edge1 = p1 - p0;
    const auto edge2 = p2 - p0;
    Vec3::cross(edge1, edge2, &normal);
    float t = Vec3::dot(position - p0, normal);
    if (t < 0.0F) {
        // test tetrahedron in next iterator
        weights.set(0.0F, 0.0F, 0.0F, -1.0F);
        return;
    }

    Vec3 coefficients;
    coefficients.transformMat3(position, tetrahedron.matrix);
    coefficients += tetrahedron.offset;

    if (tetrahedron.vertex3 == -1) {
        t = PolynomialSolver::getCubicUniqueRoot(coefficients.x, coefficients.y, coefficients.z);
    } else {
        t = PolynomialSolver::getQuadraticUniqueRoot(coefficients.x, coefficients.y, coefficients.z);
    }

    const auto v0 = p0 + _probes[tetrahedron.vertex0].normal * t;
    const auto v1 = p1 + _probes[tetrahedron.vertex1].normal * t;
    const auto v2 = p2 + _probes[tetrahedron.vertex2].normal * t;
    const auto result = getTriangleBarycentricCoord(v0, v1, v2, position);

    weights.set(result.x, result.y, result.z, 0.0F);
}

void LightProbes::initialize(LightProbeInfo *info) {
    _giScale = info->getGIScale();
    _giSamples = info->getGISamples();
    _bounces = info->getBounces();
    _reduceRinging = info->getReduceRinging();
    _showProbe = info->isShowProbe();
    _showWireframe = info->isShowWireframe();
    _lightProbeSphereVolume = info->getLightProbeSphereVolume();
    _showConvex = info->isShowConvex();
    _data = info->getData();
}

void LightProbeInfo::activate(Scene *scene, LightProbes *resource) {
    _scene = scene;
    _resource = resource;
    _resource->initialize(this);
}

bool LightProbeInfo::setNeuralProbeFieldNative(const ccstd::string &owner, LightProbesData *data, const Vec3 &min, const Vec3 &max, int32_t priority) {
    if (owner.empty() || !data || data == _data.get() || data->empty() ||
        !std::isfinite(min.x) || !std::isfinite(min.y) || !std::isfinite(min.z) ||
        !std::isfinite(max.x) || !std::isfinite(max.y) || !std::isfinite(max.z) ||
        min.x >= max.x || min.y >= max.y || min.z >= max.z) {
        return false;
    }
    const double volume = (static_cast<double>(max.x) - min.x) * (static_cast<double>(max.y) - min.y) * (static_cast<double>(max.z) - min.z);
    const auto existing = std::find_if(_neuralProbeFields.begin(), _neuralProbeFields.end(), [&owner](const NeuralProbeField &field) {
        return field.owner == owner;
    });
    const NeuralProbeField field{owner, data, min, max, volume, priority};
    if (existing == _neuralProbeFields.end()) {
        _neuralProbeFields.push_back(field);
    } else {
        *existing = field;
    }
    // Keep overlap resolution independent of registration order, matching the Web resolver.
    std::sort(_neuralProbeFields.begin(), _neuralProbeFields.end(), [](const NeuralProbeField &a, const NeuralProbeField &b) {
        if (a.priority != b.priority) return a.priority > b.priority;
        if (a.volume != b.volume) return a.volume < b.volume;
        return a.owner < b.owner;
    });
    return true;
}

void LightProbeInfo::clearNeuralProbeFieldNative(const ccstd::string &owner) {
    const auto existing = std::find_if(_neuralProbeFields.begin(), _neuralProbeFields.end(), [&owner](const NeuralProbeField &field) {
        return field.owner == owner;
    });
    if (existing != _neuralProbeFields.end()) _neuralProbeFields.erase(existing);
}

LightProbesData *LightProbeInfo::findNeuralProbeData(const Vec3 &position) const {
    for (const auto &field : _neuralProbeFields) {
        if (position.x >= field.min.x && position.y >= field.min.y && position.z >= field.min.z &&
            position.x <= field.max.x && position.y <= field.max.y && position.z <= field.max.z &&
            field.data->hasRuntimeCoefficients()) {
            return field.data.get();
        }
    }
    return nullptr;
}

ccstd::string LightProbeInfo::findNeuralProbeOwner(const LightProbesData *data) const {
    const auto field = std::find_if(_neuralProbeFields.begin(), _neuralProbeFields.end(), [data](const NeuralProbeField &entry) {
        return entry.data.get() == data;
    });
    return field == _neuralProbeFields.end() ? ccstd::string{} : field->owner;
}

void LightProbeInfo::onProbeBakeFinished() {
    onProbeBakingChanged(_scene);
}

void LightProbeInfo::onProbeBakeCleared() {
    clearSHCoefficients();
    onProbeBakingChanged(_scene);
}

void LightProbeInfo::clearSHCoefficients() {
    if (!_data) {
        return;
    }

    auto &probes = _data->getProbes();
    for (auto &probe : probes) {
        probe.coefficients.clear();
    }

    clearAllSHUBOs();
}

bool LightProbeInfo::addNode(Node *node) {
    if (!node) {
        return false;
    }

    for (auto &item : _nodes) {
        if (item.node == node) {
            return false;
        }
    }

    _nodes.emplace_back(node);

    return true;
}

bool LightProbeInfo::removeNode(Node *node) {
    if (!node) {
        return false;
    }

    for (auto iter = _nodes.begin(); iter != _nodes.end(); ++iter) {
        if (iter->node == node) {
            _nodes.erase(iter);
            return true;
        }
    }

    return false;
}

void LightProbeInfo::syncData(Node *node, const ccstd::vector<Vec3> &probes) {
    for (auto &item : _nodes) {
        if (item.node == node) {
            item.probes = probes;
            return;
        }
    }
}

void LightProbeInfo::update(bool updateTet) {
    if (!_data) {
        _data = new LightProbesData();
        if (_resource) {
            _resource->setData(_data);
        }
    }

    ccstd::vector<Vec3> points;

    for (auto &item : _nodes) {
        auto *node = item.node;
        auto &probes = item.probes;
        const auto &worldPosition = node->getWorldPosition();

        for (auto &probe : probes) {
            points.push_back(probe + worldPosition);
        }
    }

    auto pointCount = points.size();
    if (pointCount < 4) {
        resetAllTetraIndices();
        _data->reset();
        return;
    }

    _data->updateProbes(points);

    if (updateTet) {
        resetAllTetraIndices();
        _data->updateTetrahedrons();
    }
}

void LightProbeInfo::onProbeBakingChanged(Node *node) { // NOLINT(misc-no-recursion)
    if (!node) {
        return;
    }

    node->emit<Node::LightProbeBakingChanged>();

    const auto &children = node->getChildren();
    for (const auto &child : children) {
        onProbeBakingChanged(child);
    }
}

void LightProbeInfo::clearAllSHUBOs() {
    if (!_scene) {
        return;
    }

    auto *renderScene = _scene->getRenderScene();
    if (!renderScene) {
        return;
    }

    for (const auto &model : renderScene->getModels()) {
        model->clearSHUBOs();
    }
}

void LightProbeInfo::resetAllTetraIndices() {
    if (!_scene) {
        return;
    }

    auto *renderScene = _scene->getRenderScene();
    if (!renderScene) {
        return;
    }

    for (const auto &model : renderScene->getModels()) {
        model->setTetrahedronIndex(-1);
    }
}

} // namespace gi
} // namespace cc
