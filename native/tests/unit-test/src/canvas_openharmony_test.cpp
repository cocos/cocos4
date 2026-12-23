/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 copies of the Software, and to permit persons to whom the Software is
 furnished to do so, subject to the following conditions:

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

#include "base/Macros.h"

#if CC_PLATFORM == CC_PLATFORM_OPENHARMONY
    #include "gtest/gtest.h"
    #include "platform/openharmony/modules/CanvasRenderingContext2DDelegate.h"

TEST(OpenHarmonyCanvasTest, RepeatedFillsUseTheCurrentBrush) {
    cc::CanvasRenderingContext2DDelegate canvas;
    canvas.recreateBuffer(8, 4);
    // Repeat on the same canvas so leak checkers also cover per-fill resources.
    for (int i = 0; i < 256; ++i) {
        canvas.setFillStyle(255, 0, 0, 255);
        canvas.fillRect(0, 0, 4, 4);
        canvas.setFillStyle(0, 255, 0, 255);
        canvas.fillRect(4, 0, 4, 4);
    }
    const auto *pixels = canvas.getDataRef().getBytes();
    ASSERT_NE(pixels, nullptr);
    const auto *left = pixels + (8 + 1) * 4;
    const auto *right = pixels + (8 + 6) * 4;
    EXPECT_EQ(left[0], 255);
    EXPECT_EQ(left[1], 0);
    EXPECT_EQ(right[0], 0);
    EXPECT_EQ(right[1], 255);
}
#endif
