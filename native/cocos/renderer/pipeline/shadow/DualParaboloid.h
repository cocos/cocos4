#pragma once

#include "scene/PointLight.h"
#include "scene/SphereLight.h"

namespace cc {
namespace pipeline {

inline bool isPointShadowLight(const scene::Light *light) {
    return light->getType() == scene::LightType::SPHERE || light->getType() == scene::LightType::POINT;
}

struct PointShadowInfo {
    Vec3 position;
    float range;
    float pcf;
    float bias;
    float normalBias;
    bool enabled;
    bool allocated;
};

template <class T>
inline PointShadowInfo makePointShadowInfo(const T *light) {
    return {light->getPosition(), light->getRange(), light->getShadowPcf(), light->getShadowBias(),
            light->getShadowNormalBias(), light->isShadowEnabled(), light->isShadowMapEnabled()};
}

inline PointShadowInfo getPointShadowInfo(const scene::Light *light) {
    return light->getType() == scene::LightType::SPHERE
        ? makePointShadowInfo(static_cast<const scene::SphereLight *>(light))
        : makePointShadowInfo(static_cast<const scene::PointLight *>(light));
}

inline void setPointShadowAllocated(const scene::Light *light, bool value) {
    if (light->getType() == scene::LightType::SPHERE) {
        static_cast<const scene::SphereLight *>(light)->setShadowMapEnabled(value);
    } else {
        static_cast<const scene::PointLight *>(light)->setShadowMapEnabled(value);
    }
}

inline Mat4 getPointShadowView(const PointShadowInfo &info) {
    Mat4 view;
    view.m[12] = -info.position.x;
    view.m[13] = -info.position.y;
    view.m[14] = -info.position.z;
    return view;
}

} // namespace pipeline
} // namespace cc
