/****************************************************************************
Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

http://www.cocos2d-x.org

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
****************************************************************************/
#include "gfx-base/GFXDef.h"
#include "gfx-base/states/GFXGeneralBarrier.h"
#include "gfx-empty/EmptyRenderPass.h"
#include "gtest/gtest.h"

namespace cc::gfx {
namespace {

TEST(RenderPassTest, externalDependenciesAffectCompatibility) {
    // A DONT_CLEAR overlay requests LOAD at both scales.
    RenderPassInfo info;
    info.colorAttachments.emplace_back(ColorAttachment{Format::RGBA8, SampleCount::X1, LoadOp::LOAD});
    info.depthStencilAttachment.format = Format::DEPTH_STENCIL;
    info.depthStencilAttachment.depthLoadOp = info.depthStencilAttachment.stencilLoadOp = LoadOp::LOAD;
    auto &subpass = info.subpasses.emplace_back();
    subpass.colors.push_back(0);
    subpass.depthStencil = 1;

    const auto hash = [&info] {
        EmptyRenderPass pass;
        pass.initialize(info);
        return pass.getHash();
    };
    const auto direct = hash();
    GeneralBarrier before({AccessFlagBit::FRAGMENT_SHADER_READ_TEXTURE, AccessFlagBit::COLOR_ATTACHMENT_WRITE});
    GeneralBarrier after({AccessFlagBit::COLOR_ATTACHMENT_WRITE, AccessFlagBit::FRAGMENT_SHADER_READ_TEXTURE});
    info.dependencies = {{SUBPASS_EXTERNAL, 0, &before}, {0, SUBPASS_EXTERNAL, &after}};
    const auto scaled = hash();
    EXPECT_NE(direct, scaled);
    EXPECT_EQ(scaled, hash());

    auto &incoming = info.dependencies.front();
    incoming.generalBarrier = &after;
    EXPECT_NE(scaled, hash());

    // Without a barrier, Vulkan derives the dependency from the two access masks.
    const auto write = AccessFlagBit::COLOR_ATTACHMENT_WRITE;
    incoming = {SUBPASS_EXTERNAL, 0, nullptr, write, write};
    const auto explicitMasks = hash();
    incoming.prevAccesses = AccessFlagBit::FRAGMENT_SHADER_READ_TEXTURE;
    EXPECT_NE(explicitMasks, hash());
    incoming.prevAccesses = write;
    incoming.nextAccesses = AccessFlagBit::COLOR_ATTACHMENT_READ;
    EXPECT_NE(explicitMasks, hash());
}

} // namespace
} // namespace cc::gfx
