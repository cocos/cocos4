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

#include "bridge.h"

// Compile the shared C bridge in this translation unit so that JSB teardown
// can also reclaim worlds left alive by a script-engine restart.
#include <emscripten/box2d-v3/native/bridge.c>

void b2v3_cleanup(void) {
    for (uint32_t i = 1; i < count; ++i) {
        const HandleEntry* entry = &handles[i];
        if (entry->object && entry->type == WORLD_HANDLE) {
            b2v3_worldDestroy((entry->generation << INDEX_BITS) | i);
        }
    }
    free(handles);
    handles = NULL;
    capacity = 0;
    count = 1;
    firstFree = 0;
}
