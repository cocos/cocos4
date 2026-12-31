#pragma once

#include "scene/PointLight.h"
#include "scene/SphereLight.h"

namespace cc {
namespace pipeline {

inline bool isOmniLight(const scene::Light *light) {
    return light->getType() == scene::LightType::SPHERE || light->getType() == scene::LightType::POINT;
}

struct OmniLightShadowInfo {
    Vec3 position;
    float range;
    float pcf;
    float bias;
    float normalBias;
    bool enabled;
    bool allocated;
};

template <class T>
inline OmniLightShadowInfo makeOmniLightShadowInfo(const T *light) {
    return {light->getPosition(), light->getRange(), light->getShadowPcf(), light->getShadowBias(),
            light->getShadowNormalBias(), light->isShadowEnabled(), light->isShadowMapEnabled()};
}

inline OmniLightShadowInfo getOmniLightShadowInfo(const scene::Light *light) {
    return light->getType() == scene::LightType::SPHERE
        ? makeOmniLightShadowInfo(static_cast<const scene::SphereLight *>(light))
        : makeOmniLightShadowInfo(static_cast<const scene::PointLight *>(light));
}

inline void setOmniLightShadowAllocated(const scene::Light *light, bool value) {
    if (light->getType() == scene::LightType::SPHERE) {
        static_cast<const scene::SphereLight *>(light)->setShadowMapEnabled(value);
    } else {
        static_cast<const scene::PointLight *>(light)->setShadowMapEnabled(value);
    }
}

inline Mat4 getOmniLightShadowView(const OmniLightShadowInfo &info) {
    Mat4 view;
    view.m[12] = -info.position.x;
    view.m[13] = -info.position.y;
    view.m[14] = -info.position.z;
    return view;
}

} // namespace pipeline
} // namespace cc
