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

#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// C ABI shared with external/emscripten/box2d-v3/native/bridge.c.
// The native bridge includes this header to check the signatures at compile time.
void* b2v3_alloc(size_t bytes);
void b2v3_free(void* memory);
uint32_t b2v3_worldCreate(float gx, float gy, int allowSleep);
void b2v3_worldDestroy(uint32_t handle);
void b2v3_worldStep(uint32_t handle, float dt, int subSteps);
int b2v3_worldEventCount(uint32_t handle);
void b2v3_worldEvent(uint32_t handle, int index, uint32_t* out);
int b2v3_worldContactHitCount(uint32_t handle);
int b2v3_worldReadContactHit(uint32_t handle, int index, uint32_t* out);
int b2v3_worldJointEventCount(uint32_t handle);
uint32_t b2v3_worldJointEvent(uint32_t handle, int index);
int b2v3_worldReadManifold(uint32_t handle, int index, float* out);
void b2v3_worldGravity(uint32_t handle, float x, float y);
void b2v3_worldTune(uint32_t handle, int key, float value);
void b2v3_worldContactTuning(uint32_t handle, float hertz, float damping, float pushSpeed);
void b2v3_worldRayWithMode(uint32_t handle, float x, float y, float dx, float dy, uint32_t mask, int mode);
void b2v3_worldRay(uint32_t handle, float x, float y, float dx, float dy, uint32_t mask);
void b2v3_worldShapeCastWithMode(uint32_t handle, const float* points, int pointCount, float radius,
                                 float x, float y, float dx, float dy, uint32_t mask, int mode);
void b2v3_worldShapeCast(uint32_t handle, const float* points, int pointCount, float radius,
                         float x, float y, float dx, float dy, uint32_t mask);
void b2v3_worldOverlap(uint32_t handle, float xMin, float yMin, float xMax, float yMax, uint32_t mask);
int b2v3_worldHitCount(uint32_t handle);
void b2v3_worldHit(uint32_t handle, int index, uint32_t* out);
uint32_t b2v3_bodyCreate(uint32_t handle, int type, float x, float y, float angle);
void b2v3_bodyDestroy(uint32_t handle);
void b2v3_bodySetTransform(uint32_t handle, float x, float y, float angle);
void b2v3_bodyReadTransform(uint32_t handle, float* out);
void b2v3_bodySetVelocity(uint32_t handle, float x, float y);
void b2v3_bodyReadVelocity(uint32_t handle, float* out);
void b2v3_bodySetFloat(uint32_t handle, int key, float value);
void b2v3_bodySetTranslationLocks(uint32_t handle, int lockX, int lockY);
float b2v3_bodyGetFloat(uint32_t handle, int key);
void b2v3_bodyVector(uint32_t handle, int op, float x, float y, float px, float py, int wake);
void b2v3_bodyTorque(uint32_t handle, int op, float value, int wake);
void b2v3_bodyReadCenter(uint32_t handle, int isLocal, float* out);
void b2v3_shapeSetMaterial(uint32_t handle, float rollingResistance, float tangentSpeed,
                           int frictionCombine, int restitutionCombine);
void b2v3_shapeReadPairMaterial(uint32_t a, uint32_t b, float* out);
uint32_t b2v3_shapeBox(uint32_t handle, float cx, float cy, float halfW, float halfH, float angle,
                       float density, float friction, float restitution, int sensor, uint32_t category, uint32_t mask);
uint32_t b2v3_shapeCircle(uint32_t handle, float cx, float cy, float radius,
                          float density, float friction, float restitution, int sensor, uint32_t category, uint32_t mask);
uint32_t b2v3_shapeCapsule(uint32_t handle, float x1, float y1, float x2, float y2, float radius,
                           float density, float friction, float restitution, int sensor, uint32_t category, uint32_t mask);
uint32_t b2v3_shapePolygon(uint32_t handle, const float* points, int pointCount,
                           float density, float friction, float restitution, int sensor, uint32_t category, uint32_t mask);
void b2v3_shapeDestroy(uint32_t handle);
void b2v3_shapeSetFilter(uint32_t handle, uint32_t category, uint32_t mask);
void b2v3_shapeEnableHitEvents(uint32_t handle, int enabled);
void b2v3_shapeReadAABB(uint32_t handle, float* out);
int b2v3_shapeTestPoint(uint32_t handle, float x, float y);
uint32_t b2v3_jointCreate(int kind, uint32_t bodyA, uint32_t bodyB, float ax, float ay, float bx,
                          float by, float angleA, float angleB, int collideConnected, const float* p);
void b2v3_jointSetCollideConnected(uint32_t handle, int collideConnected);
void b2v3_jointSetBreakThresholds(uint32_t handle, float force, float torque);
void b2v3_jointDestroy(uint32_t handle);

// Release worlds and invalidate the handle pool when JSB shuts down.
void b2v3_cleanup(void);

#ifdef __cplusplus
}
#endif
