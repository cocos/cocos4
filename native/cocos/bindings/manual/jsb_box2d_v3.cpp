/****************************************************************************
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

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

#include "jsb_box2d_v3.h"
#include <tuple>
#include <type_traits>
#include "box2d-v3/bridge.h"

namespace {

// Match SCRATCH_WORDS in physics-world.ts. The largest record is eight 2D
// vertices. The bridge only borrows this buffer for the duration of a call.
constexpr size_t SCRATCH_BYTES = 16 * sizeof(float);

template <typename T>
bool readArgument(const se::Value &value, T &out) {
    if constexpr (std::is_pointer_v<T>) {
        static_assert(std::is_same_v<T, float *> || std::is_same_v<T, const float *> || std::is_same_v<T, uint32_t *>);
        if (!value.isObject() || !value.toObject()->isArrayBuffer()) {
            return false;
        }
        uint8_t *data = nullptr;
        size_t bytes = 0;
        if (!value.toObject()->getArrayBufferData(&data, &bytes) || !data || bytes < SCRATCH_BYTES) {
            return false;
        }
        out = reinterpret_cast<T>(data);
    } else {
        if (!value.isNumber()) {
            return false;
        }
        if constexpr (std::is_same_v<T, float>) {
            out = value.toFloat();
        } else {
            // Collision masks can arrive as either signed JS bitwise results or uint32.
            const double n = value.toDouble();
            if (!(n >= INT32_MIN && n <= (std::is_unsigned_v<T> ? UINT32_MAX : INT32_MAX))) {
                return false;
            }
            out = static_cast<T>(static_cast<int64_t>(n));
        }
    }
    return true;
}

template <typename Result, typename... Args>
bool invoke(se::State &state, Result (*function)(Args...), const char *name) {
    const auto &args = state.args();
    std::tuple<Args...> values;
    size_t index = 0;
    if (args.size() != sizeof...(Args) || !std::apply([&](auto &...value) {
            return (readArgument(args[index++], value) && ...);
        },
                                                      values)) {
        SE_REPORT_ERROR("Invalid arguments for %s", name);
        return false;
    }
    if constexpr (std::is_void_v<Result>) {
        std::apply(function, values);
    } else {
        state.rval().setDouble(std::apply(function, values));
    }
    return true;
}

// Keep the same entry points as the Web bridge, except for pointer allocation.
// JS only sees generation-checked handles and JS-owned scratch buffers.
#define BOX2D_V3_FUNCTIONS(BIND)        \
    BIND(b2v3_worldCreate)              \
    BIND(b2v3_worldDestroy)             \
    BIND(b2v3_worldStep)                \
    BIND(b2v3_worldEventCount)          \
    BIND(b2v3_worldEvent)               \
    BIND(b2v3_worldContactHitCount)     \
    BIND(b2v3_worldReadContactHit)      \
    BIND(b2v3_worldJointEventCount)     \
    BIND(b2v3_worldJointEvent)          \
    BIND(b2v3_worldReadManifold)        \
    BIND(b2v3_worldGravity)             \
    BIND(b2v3_worldTune)                \
    BIND(b2v3_worldContactTuning)       \
    BIND(b2v3_worldRayWithMode)         \
    BIND(b2v3_worldRay)                 \
    BIND(b2v3_worldShapeCastWithMode)   \
    BIND(b2v3_worldShapeCast)           \
    BIND(b2v3_worldOverlap)             \
    BIND(b2v3_worldHitCount)            \
    BIND(b2v3_worldHit)                 \
    BIND(b2v3_bodyCreate)               \
    BIND(b2v3_bodyDestroy)              \
    BIND(b2v3_bodySetTransform)         \
    BIND(b2v3_bodyReadTransform)        \
    BIND(b2v3_bodySetVelocity)          \
    BIND(b2v3_bodyReadVelocity)         \
    BIND(b2v3_bodySetFloat)             \
    BIND(b2v3_bodySetTranslationLocks)  \
    BIND(b2v3_bodyGetFloat)             \
    BIND(b2v3_bodyVector)               \
    BIND(b2v3_bodyTorque)               \
    BIND(b2v3_bodyReadCenter)           \
    BIND(b2v3_shapeSetMaterial)         \
    BIND(b2v3_shapeReadPairMaterial)    \
    BIND(b2v3_shapeBox)                 \
    BIND(b2v3_shapeCircle)              \
    BIND(b2v3_shapeCapsule)             \
    BIND(b2v3_shapePolygon)             \
    BIND(b2v3_shapeDestroy)             \
    BIND(b2v3_shapeSetFilter)           \
    BIND(b2v3_shapeEnableHitEvents)     \
    BIND(b2v3_shapeReadAABB)            \
    BIND(b2v3_shapeTestPoint)           \
    BIND(b2v3_jointCreate)              \
    BIND(b2v3_jointSetCollideConnected) \
    BIND(b2v3_jointSetBreakThresholds)  \
    BIND(b2v3_jointDestroy)

#define DECLARE_BINDING(name)              \
    bool js_##name(se::State &state) {     \
        return invoke(state, name, #name); \
    }                                      \
    SE_BIND_FUNC(js_##name)
BOX2D_V3_FUNCTIONS(DECLARE_BINDING)
#undef DECLARE_BINDING

} // namespace

bool register_all_box2d_v3(se::Object *global) {
    se::HandleObject api(se::Object::createPlainObject());
#define REGISTER_BINDING(name)                         \
    if (!api->defineFunction(#name, _SE(js_##name))) { \
        return false;                                  \
    }
    BOX2D_V3_FUNCTIONS(REGISTER_BINDING)
#undef REGISTER_BINDING
#undef BOX2D_V3_FUNCTIONS
    se::ScriptEngine::getInstance()->addBeforeCleanupHook(b2v3_cleanup);
    return global->setProperty("b2v3jsb", se::Value(api));
}
