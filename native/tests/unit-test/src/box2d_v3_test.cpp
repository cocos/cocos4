/****************************************************************************
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do
so, subject to the following conditions:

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

#if CC_USE_BOX2D_V3

    #include "bindings/manual/box2d-v3/bridge.h"
    #include "bindings/manual/jsb_box2d_v3.h"
    #include "box2d-v3/include/box2d/base.h"
    #include "gtest/gtest.h"

namespace {

struct CleanupGuard {
    ~CleanupGuard() { b2v3_cleanup(); }
};

TEST(Box2DV3, ShapeCastThroughJSB) {
    ASSERT_EQ(0U, b2GetByteCount());
    CleanupGuard guard;
    auto *engine = se::ScriptEngine::getInstance();
    auto *global = engine->getGlobalObject();
    ASSERT_TRUE(register_all_box2d_v3(global));
    // Exercise the real bindings, including signed bit masks and borrowed JS buffers.
    se::Value result;
    const bool success = engine->evalString(R"JS(
        (() => {
            const api = b2v3jsb;
            const world = api.b2v3_worldCreate(0, -10, 1);
            const body = api.b2v3_bodyCreate(world, 0, 0, 0, 0);
            const category = 1 << 31;
            const capsule = api.b2v3_shapeCapsule(body, 0, -1, 0, 1, 0.5, 1, 0, 0, 0, category, -1);
            const buffer = new ArrayBuffer(64);
            api.b2v3_worldShapeCast(world, buffer, 1, 0.5, -2, 0, 4, 0, category);
            const count = api.b2v3_worldHitCount(world);
            api.b2v3_worldHit(world, 0, buffer);
            const shape = new Uint32Array(buffer)[0];
            const fraction = new Float32Array(buffer)[5];
            api.b2v3_worldDestroy(world);
            return capsule !== 0 && count === 1 && shape === capsule && Math.abs(fraction - 0.25) < 0.01;
        })()
    )JS",
                                            0, &result);
    global->deleteProperty("b2v3jsb");
    ASSERT_TRUE(success);
    ASSERT_TRUE(result.isBoolean());
    EXPECT_TRUE(result.toBoolean());
    EXPECT_EQ(0U, b2GetByteCount());
}

TEST(Box2DV3, CleansUpWorldsOnRestart) {
    // Cleanup is global to the JS runtime. Do not disturb a world owned by
    // another test.
    ASSERT_EQ(0U, b2GetByteCount());
    CleanupGuard guard;

    constexpr int dynamicBody = 2;
    for (int cycle = 0; cycle < 2; ++cycle) {
        const auto first = b2v3_worldCreate(0, -10, 1);
        const auto second = b2v3_worldCreate(0, 10, 1);
        ASSERT_NE(0U, first);
        ASSERT_NE(0U, second);
        const auto falling = b2v3_bodyCreate(first, dynamicBody, 0, 0, 0);
        const auto rising = b2v3_bodyCreate(second, dynamicBody, 0, 0, 0);
        ASSERT_NE(0U, falling);
        ASSERT_NE(0U, rising);
        float pose[3]{};
        b2v3_worldStep(first, 1.F / 60.F, 4);
        b2v3_bodyReadTransform(falling, pose);
        EXPECT_LT(pose[1], 0.F);
        b2v3_bodyReadTransform(rising, pose);
        EXPECT_EQ(0.F, pose[1]);

        b2v3_worldDestroy(first);
        EXPECT_EQ(0U, b2v3_bodyCreate(first, dynamicBody, 0, 0, 0));
        b2v3_worldStep(second, 1.F / 60.F, 4);
        b2v3_bodyReadTransform(rising, pose);
        EXPECT_GT(pose[1], 0.F);

        // JSB teardown must reclaim the remaining world even without worldDestroy.
        b2v3_cleanup();
        b2v3_cleanup();
        EXPECT_EQ(0U, b2GetByteCount());
        EXPECT_EQ(0U, b2v3_bodyCreate(second, dynamicBody, 0, 0, 0));
    }
}

TEST(Box2DV3, ReportsBreakInOverflowSolver) {
    ASSERT_EQ(0U, b2GetByteCount());
    CleanupGuard guard;
    const auto world = b2v3_worldCreate(0, -10, 1);
    ASSERT_NE(0U, world);
    const auto body = b2v3_bodyCreate(world, 2, 0, -2, 0);
    const auto ground = b2v3_bodyCreate(world, 0, 0, 0, 0);
    ASSERT_NE(0U, b2v3_shapeBox(body, 0, 0, 0.5F, 0.5F, 0, 1, 0, 0, 0, 1, 1));

    // Fill the regular solver slots with slack ropes. Only the weld supports the weight.
    constexpr int rope = 0;
    constexpr int weld = 2;
    const float slack[] = {20.F, 0.F};
    for (int i = 0; i < 22; ++i) {
        ASSERT_NE(0U, b2v3_jointCreate(rope, body, ground, 0, 0, 0, 0, 0, 0, 0, slack));
    }
    const float rigid[] = {0.F, 0.F};
    const auto joint = b2v3_jointCreate(weld, body, ground, 0, 0, 0, -2, 0, 0, 0, rigid);
    ASSERT_NE(0U, joint);
    b2v3_jointSetBreakThresholds(joint, 1, 0);
    b2v3_worldStep(world, 1.F / 60.F, 4);
    ASSERT_EQ(1, b2v3_worldJointEventCount(world));
    EXPECT_EQ(joint, b2v3_worldJointEvent(world, 0));
}

} // namespace

#endif
