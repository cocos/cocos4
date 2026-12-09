#include <box2d/box2d.h>
#include <box2d/constants.h>
#include <emscripten/emscripten.h>

#include <float.h>
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define EXPORT EMSCRIPTEN_KEEPALIVE

typedef uint32_t Handle;

typedef enum
{
    WORLD_HANDLE,
    BODY_HANDLE,
    SHAPE_HANDLE,
    JOINT_HANDLE,
} HandleType;

typedef struct
{
    void* object;
    HandleType type;
    uint32_t generation;
    uint32_t nextFree;
} HandleEntry;

// Keep these handles within the positive signed i32 range, so WASM returns the
// same number that JS reads from Uint32Array event and query records.
enum { INDEX_BITS = 20, INDEX_MASK = (1 << INDEX_BITS) - 1, MAX_GENERATION = (1 << 11) - 1 };
static HandleEntry* handles;
static uint32_t capacity;
static uint32_t count = 1;
static uint32_t firstFree;

static void* resize(void* pointer, size_t bytes)
{
    void* result = realloc(pointer, bytes);
    if (!result)
    {
        abort();
    }
    return result;
}

static Handle allocateHandle(void* object, HandleType type)
{
    uint32_t index;
    if (firstFree != 0)
    {
        index = firstFree;
        firstFree = handles[index].nextFree;
    }
    else
    {
        if (count > INDEX_MASK)
        {
            abort();
        }
        index = count++;
        if (index >= capacity)
        {
            capacity = capacity == 0 ? 32 : 2 * capacity;
            handles = resize(handles, capacity * sizeof(*handles));
        }
        handles[index].generation = 1;
    }
    HandleEntry* entry = handles + index;
    entry->object = object;
    entry->type = type;
    return (entry->generation << INDEX_BITS) | index;
}

static void* getObject(Handle handle, HandleType type)
{
    uint32_t index = handle & INDEX_MASK;
    if (index == 0 || index >= count)
    {
        return NULL;
    }
    const HandleEntry* entry = handles + index;
    return entry->generation == handle >> INDEX_BITS && entry->type == type ? entry->object : NULL;
}

static void releaseHandle(Handle handle)
{
    uint32_t index = handle & INDEX_MASK;
    HandleEntry* entry = handles + index;
    entry->object = NULL;
    if (entry->generation != MAX_GENERATION)
    {
        entry->generation++;
        entry->nextFree = firstFree;
        firstFree = index;
    }
}

typedef struct Shape Shape;
typedef struct Body Body;
typedef struct Joint Joint;

typedef struct
{
    uint32_t kind;
    Handle shapeA;
    Handle shapeB;
    b2ContactId contact;
} ContactEvent;

typedef struct
{
    Handle shape;
    b2Vec2 point;
    b2Vec2 normal;
    float fraction;
} QueryHit;

typedef struct
{
    b2WorldId id;
    Body* firstBody;
    Joint* firstJoint;
    ContactEvent* events;
    int eventCount;
    int eventCapacity;
    QueryHit* hits;
    int hitCount;
    int hitCapacity;
} World;

struct Body
{
    b2BodyId id;
    Handle handle;
    Body* next;
    Body** previous;
    World* world;
    Shape* firstShape;
};

struct Shape
{
    b2ShapeId id;
    Handle handle;
    Shape* next;
    Shape** previous;
};

struct Joint
{
    b2JointId id;
    Handle handle;
    Joint* next;
    Joint** previous;
};

static const b2Vec2 vecZero = {0, 0};
// Cocos uses 32-bit groups. This reserved query bit lets raycasts and
// overlaps find shapes even when their in-simulation collision mask is zero.
static const uint64_t queryCategory = UINT64_C(1) << 63;

// Preserve Cocos-authored rotations at the boundary. Box2D's deterministic
// trigonometric approximations remain in use inside the simulation.
static b2Rot authoredRotation(float angle)
{
    return (b2Rot){cosf(angle), sinf(angle)};
}

static void forgetShape(Shape* shape)
{
    *shape->previous = shape->next;
    if (shape->next)
    {
        shape->next->previous = shape->previous;
    }
    releaseHandle(shape->handle);
    free(shape);
}

static void forgetBody(Body* body)
{
    while (body->firstShape)
    {
        forgetShape(body->firstShape);
    }
    *body->previous = body->next;
    if (body->next)
    {
        body->next->previous = body->previous;
    }
    releaseHandle(body->handle);
    free(body);
}

static void forgetJoint(Joint* joint)
{
    *joint->previous = joint->next;
    if (joint->next)
    {
        joint->next->previous = joint->previous;
    }
    releaseHandle(joint->handle);
    free(joint);
}

EXPORT void* b2v3_alloc(size_t bytes)
{
    return resize(NULL, bytes);
}

EXPORT void b2v3_free(void* memory)
{
    free(memory);
}

EXPORT Handle b2v3_worldCreate(float gx, float gy, int allowSleep)
{
    b2WorldDef def = b2DefaultWorldDef();
    def.gravity = (b2Vec2){gx, gy};
    def.enableSleep = allowSleep != 0;
    def.workerCount = 1;
    b2WorldId id = b2CreateWorld(&def);
    if (B2_IS_NULL(id))
    {
        return 0;
    }
    World* world = resize(NULL, sizeof(*world));
    *world = (World){.id = id};
    return allocateHandle(world, WORLD_HANDLE);
}

EXPORT void b2v3_worldDestroy(Handle handle)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world)
    {
        return;
    }
    b2DestroyWorld(world->id);
    while (world->firstJoint)
    {
        forgetJoint(world->firstJoint);
    }
    while (world->firstBody)
    {
        forgetBody(world->firstBody);
    }
    releaseHandle(handle);
    free(world->events);
    free(world->hits);
    free(world);
}

static Handle shapeHandle(b2ShapeId id)
{
    if (!b2Shape_IsValid(id))
    {
        return 0;
    }
    return (Handle)(uintptr_t)b2Shape_GetUserData(id);
}

static void addEvent(World* world, uint32_t kind, b2ShapeId a, b2ShapeId b, b2ContactId contact)
{
    Handle shapeA = shapeHandle(a);
    Handle shapeB = shapeHandle(b);
    if (!shapeA || !shapeB)
    {
        return;
    }
    if (world->eventCount == world->eventCapacity)
    {
        world->eventCapacity = world->eventCapacity == 0 ? 16 : world->eventCapacity * 2;
        world->events = resize(world->events, world->eventCapacity * sizeof(*world->events));
    }
    world->events[world->eventCount++] = (ContactEvent){kind, shapeA, shapeB, contact};
}

EXPORT void b2v3_worldStep(Handle handle, float dt, int subSteps)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world)
    {
        return;
    }
    b2World_Step(world->id, dt, subSteps);
    world->eventCount = 0;
    b2ContactEvents collisions = b2World_GetContactEvents(world->id);
    b2SensorEvents sensors = b2World_GetSensorEvents(world->id);
    for (int i = 0; i < collisions.beginCount; i++)
    {
        const b2ContactBeginTouchEvent* event = collisions.beginEvents + i;
        addEvent(world, 0, event->shapeIdA, event->shapeIdB, event->contactId);
    }
    for (int i = 0; i < sensors.beginCount; i++)
    {
        const b2SensorBeginTouchEvent* event = sensors.beginEvents + i;
        addEvent(world, 0, event->sensorShapeId, event->visitorShapeId, b2_nullContactId);
    }
    for (int i = 0; i < collisions.endCount; i++)
    {
        const b2ContactEndTouchEvent* event = collisions.endEvents + i;
        addEvent(world, 1, event->shapeIdA, event->shapeIdB, b2_nullContactId);
    }
    for (int i = 0; i < sensors.endCount; i++)
    {
        const b2SensorEndTouchEvent* event = sensors.endEvents + i;
        addEvent(world, 1, event->sensorShapeId, event->visitorShapeId, b2_nullContactId);
    }
}

EXPORT int b2v3_worldEventCount(Handle handle)
{
    World* world = getObject(handle, WORLD_HANDLE);
    return world ? world->eventCount : 0;
}

EXPORT void b2v3_worldEvent(Handle handle, int index, uint32_t* out)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (world && index >= 0 && index < world->eventCount)
    {
        const ContactEvent* event = world->events + index;
        out[0] = event->kind;
        out[1] = event->shapeA;
        out[2] = event->shapeB;
    }
}

EXPORT int b2v3_worldContactHitCount(Handle handle)
{
    World* world = getObject(handle, WORLD_HANDLE);
    return world ? b2World_GetContactEvents(world->id).hitCount : 0;
}

EXPORT int b2v3_worldReadContactHit(Handle handle, int index, uint32_t* out)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world)
    {
        return 0;
    }
    b2ContactEvents events = b2World_GetContactEvents(world->id);
    if (index < 0 || index >= events.hitCount)
    {
        return 0;
    }
    const b2ContactHitEvent* event = events.hitEvents + index;
    out[0] = shapeHandle(event->shapeIdA);
    out[1] = shapeHandle(event->shapeIdB);
    if (!out[0] || !out[1])
    {
        return 0;
    }
    // Keep the handle and float payload layouts distinct, as with query hits.
    const float fields[] = {event->point.x, event->point.y, event->normal.x, event->normal.y, event->approachSpeed};
    memcpy(out + 2, fields, sizeof(fields));
    return 1;
}

EXPORT int b2v3_worldJointEventCount(Handle handle)
{
    World* world = getObject(handle, WORLD_HANDLE);
    return world ? b2World_GetJointEvents(world->id).count : 0;
}

EXPORT Handle b2v3_worldJointEvent(Handle handle, int index)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world)
    {
        return 0;
    }
    b2JointEvents events = b2World_GetJointEvents(world->id);
    if (index < 0 || index >= events.count)
    {
        return 0;
    }
    return (Handle)(uintptr_t)events.jointEvents[index].userData;
}

EXPORT int b2v3_worldReadManifold(Handle handle, int index, float* out)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world || index < 0 || index >= world->eventCount)
    {
        return 0;
    }
    b2ContactId contact = world->events[index].contact;
    if (B2_IS_NULL(contact) || !b2Contact_IsValid(contact))
    {
        return 0;
    }
    b2ContactData data = b2Contact_GetData(contact);
    b2Manifold manifold = data.manifold;
    b2Pos center = b2Body_GetWorldCenter(b2Shape_GetBody(data.shapeIdA));
    out[0] = manifold.normal.x;
    out[1] = manifold.normal.y;
    for (int i = 0; i < manifold.pointCount; i++)
    {
        const b2ManifoldPoint* point = manifold.points + i;
        float* pointOut = out + 2 + 5 * i;
        b2Pos worldPoint = b2OffsetPos(center, point->anchorA);
        pointOut[0] = worldPoint.x;
        pointOut[1] = worldPoint.y;
        pointOut[2] = point->separation;
        pointOut[3] = point->normalImpulse;
        pointOut[4] = point->tangentImpulse;
    }
    return manifold.pointCount;
}

EXPORT void b2v3_worldGravity(Handle handle, float x, float y)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (world)
    {
        b2World_SetGravity(world->id, (b2Vec2){x, y});
    }
}

EXPORT void b2v3_worldTune(Handle handle, int key, float value)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world)
    {
        return;
    }
    b2WorldId id = world->id;
    switch (key)
    {
        case 0: b2World_EnableSleeping(id, value != 0); break;
        case 1: b2World_SetRestitutionThreshold(id, value); break;
        case 2: b2World_SetMaxLinearSpeed(id, value); break;
        case 3: b2World_EnableContinuous(id, value != 0); break;
        case 4: b2World_EnableWarmStarting(id, value != 0); break;
        case 5: b2World_SetHitEventThreshold(id, value); break;
    }
}

EXPORT void b2v3_worldContactTuning(Handle handle, float hertz, float damping, float pushSpeed)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (world)
    {
        b2World_SetContactTuning(world->id, hertz, damping, pushSpeed);
    }
}

static void addHit(World* world, Handle shape, b2Vec2 point, b2Vec2 normal, float fraction)
{
    if (!shape)
    {
        return;
    }
    if (world->hitCount == world->hitCapacity)
    {
        world->hitCapacity = world->hitCapacity == 0 ? 16 : world->hitCapacity * 2;
        world->hits = resize(world->hits, world->hitCapacity * sizeof(*world->hits));
    }
    world->hits[world->hitCount++] = (QueryHit){shape, point, normal, fraction};
}

static float castCallback(b2ShapeId id, b2Pos point, b2Vec2 normal, float fraction, void* context)
{
    // Both casts ignore initial overlaps, which Box2D can report at fraction zero.
    if (fraction > 0)
    {
        addHit(context, shapeHandle(id), point, normal, fraction);
    }
    return 1;
}

EXPORT void b2v3_worldRay(Handle handle, float x, float y, float dx, float dy, uint32_t mask)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world)
    {
        return;
    }
    world->hitCount = 0;
    const b2QueryFilter filter = {.categoryBits = queryCategory, .maskBits = mask};
    b2World_CastRay(world->id, (b2Pos){x, y}, (b2Vec2){dx, dy}, filter, castCallback, world);
}

EXPORT void b2v3_worldShapeCast(Handle handle, const float* points, int pointCount, float radius,
    float x, float y, float dx, float dy, uint32_t mask)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world)
    {
        return;
    }
    world->hitCount = 0;
    if (!points || pointCount < 1 || pointCount > B2_MAX_POLYGON_VERTICES || !isfinite(radius) || radius < 0 ||
        !isfinite(x) || !isfinite(y) || !isfinite(dx) || !isfinite(dy) || (dx == 0 && dy == 0))
    {
        return;
    }
    b2Vec2 vertices[B2_MAX_POLYGON_VERTICES];
    for (int i = 0; i < pointCount; i++)
    {
        b2Vec2 vertex = (b2Vec2){points[2 * i], points[2 * i + 1]};
        if (!b2IsValidVec2(vertex))
        {
            return;
        }
        vertices[i] = vertex;
    }
    b2ShapeProxy proxy = b2MakeProxy(vertices, pointCount, radius);
    const b2QueryFilter filter = {.categoryBits = queryCategory, .maskBits = mask};
    b2World_CastShape(world->id, (b2Pos){x, y}, &proxy, (b2Vec2){dx, dy}, filter, castCallback, world);
}

typedef struct
{
    World* world;
    b2AABB aabb;
} OverlapContext;

static bool overlapCallback(b2ShapeId id, void* context)
{
    OverlapContext* query = context;
    b2AABB bounds = b2Shape_GetBounds(id);
    b2AABB aabb = query->aabb;
    if (aabb.lowerBound.x <= bounds.upperBound.x && aabb.upperBound.x >= bounds.lowerBound.x &&
        aabb.lowerBound.y <= bounds.upperBound.y && aabb.upperBound.y >= bounds.lowerBound.y)
    {
        addHit(query->world, shapeHandle(id), vecZero, vecZero, 0);
    }
    return true;
}

EXPORT void b2v3_worldOverlap(Handle handle, float xMin, float yMin, float xMax, float yMax, uint32_t mask)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world)
    {
        return;
    }
    world->hitCount = 0;
    const b2QueryFilter filter = {.categoryBits = queryCategory, .maskBits = mask};
    b2AABB aabb = {{xMin, yMin}, {xMax, yMax}};
    OverlapContext query = {world, aabb};
    b2World_OverlapAABB(world->id, vecZero, aabb, filter, overlapCallback, &query);
}

EXPORT int b2v3_worldHitCount(Handle handle)
{
    World* world = getObject(handle, WORLD_HANDLE);
    return world ? world->hitCount : 0;
}

EXPORT void b2v3_worldHit(Handle handle, int index, uint32_t* out)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (world && index >= 0 && index < world->hitCount)
    {
        const QueryHit* hit = world->hits + index;
        out[0] = hit->shape;
        // wasm32 gives float and uint32_t the same alignment. Keep the two
        // layouts explicit rather than accessing one type through the other.
        const float fields[] = {hit->point.x, hit->point.y, hit->normal.x, hit->normal.y, hit->fraction};
        memcpy(out + 1, fields, sizeof(fields));
    }
}

// Legacy Cocos JS Box2D applies linear forces to dynamic bodies even before
// they have a positive-density fixture. Keep that behavior at the boundary.
static void preserveDynamicMass(b2BodyId id)
{
    if (b2Body_GetType(id) == b2_dynamicBody && b2Body_GetMass(id) == 0)
    {
        b2Body_SetMassData(id, (b2MassData){.mass = 1});
    }
}

EXPORT Handle b2v3_bodyCreate(Handle handle, int type, float x, float y, float angle)
{
    World* world = getObject(handle, WORLD_HANDLE);
    if (!world)
    {
        return 0;
    }
    b2BodyDef def = b2DefaultBodyDef();
    def.type = (b2BodyType)type;
    def.position = (b2Pos){x, y};
    def.rotation = authoredRotation(angle);
    b2BodyId id = b2CreateBody(world->id, &def);
    if (B2_IS_NULL(id))
    {
        return 0;
    }
    preserveDynamicMass(id);
    Body* body = resize(NULL, sizeof(*body));
    *body = (Body){.id = id, .world = world, .next = world->firstBody, .previous = &world->firstBody};
    if (world->firstBody)
    {
        world->firstBody->previous = &body->next;
    }
    world->firstBody = body;
    body->handle = allocateHandle(body, BODY_HANDLE);
    return body->handle;
}

EXPORT void b2v3_bodyDestroy(Handle handle)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (body)
    {
        b2DestroyBody(body->id);
        forgetBody(body);
    }
}

EXPORT void b2v3_bodySetTransform(Handle handle, float x, float y, float angle)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (body)
    {
        b2Body_SetTransform(body->id, (b2Pos){x, y}, authoredRotation(angle));
    }
}

EXPORT void b2v3_bodyReadTransform(Handle handle, float* out)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (body)
    {
        b2WorldTransform transform = b2Body_GetTransform(body->id);
        out[0] = transform.p.x;
        out[1] = transform.p.y;
        // Preserve the authored angle on scene writeback without changing
        // Box2D's deterministic math used inside the simulation.
        out[2] = atan2f(transform.q.s, transform.q.c);
    }
}

EXPORT void b2v3_bodySetVelocity(Handle handle, float x, float y)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (body)
    {
        b2Body_SetLinearVelocity(body->id, (b2Vec2){x, y});
    }
}

static void writeVec(float* out, b2Vec2 v)
{
    out[0] = v.x;
    out[1] = v.y;
}

EXPORT void b2v3_bodyReadVelocity(Handle handle, float* out)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (body)
    {
        writeVec(out, b2Body_GetLinearVelocity(body->id));
    }
}

EXPORT void b2v3_bodySetFloat(Handle handle, int key, float value)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (!body)
    {
        return;
    }
    b2BodyId id = body->id;
    switch (key)
    {
        case 0: b2Body_SetAngularVelocity(id, value); break;
        case 1: b2Body_SetLinearDamping(id, value); break;
        case 2: b2Body_SetAngularDamping(id, value); break;
        case 3: b2Body_SetGravityScale(id, value); break;
        case 4: b2Body_SetAwake(id, value != 0); break;
        case 5: b2Body_EnableSleeping(id, value != 0); break;
        case 6: b2Body_SetBullet(id, value != 0); break;
        case 7:
        {
            b2MotionLocks locks = b2Body_GetMotionLocks(id);
            locks.angularZ = value != 0;
            b2Body_SetMotionLocks(id, locks);
            preserveDynamicMass(id);
            break;
        }
        case 10:
            b2Body_SetType(id, (b2BodyType)value);
            preserveDynamicMass(id);
            break;
        case 11:
            if (value != 0)
            {
                b2Body_Enable(id);
            }
            else
            {
                b2Body_Disable(id);
            }
            break;
        case 12: b2Body_SetSleepThreshold(id, value); break;
    }
}

EXPORT void b2v3_bodySetTranslationLocks(Handle handle, int lockX, int lockY)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (body)
    {
        b2MotionLocks locks = b2Body_GetMotionLocks(body->id);
        locks.linearX = lockX != 0;
        locks.linearY = lockY != 0;
        b2Body_SetMotionLocks(body->id, locks);
        preserveDynamicMass(body->id);
    }
}

EXPORT float b2v3_bodyGetFloat(Handle handle, int key)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (!body)
    {
        return 0;
    }
    b2BodyId id = body->id;
    switch (key)
    {
        case 0: return b2Body_GetAngularVelocity(id);
        case 1: return b2Body_GetLinearDamping(id);
        case 2: return b2Body_GetAngularDamping(id);
        case 3: return b2Body_GetGravityScale(id);
        case 4: return b2Body_IsAwake(id);
        case 5: return b2Body_IsSleepingEnabled(id);
        case 6: return b2Body_IsBullet(id);
        case 7: return b2Body_GetMotionLocks(id).angularZ;
        case 8: return b2Body_GetMass(id);
        case 9: return b2Body_GetRotationalInertia(id);
        case 10: return b2Body_GetType(id);
        case 11: return b2Body_IsEnabled(id);
        case 12: return b2Body_GetSleepThreshold(id);
        default: return 0;
    }
}

EXPORT void b2v3_bodyVector(Handle handle, int op, float x, float y, float px, float py, int wake)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (!body)
    {
        return;
    }
    b2BodyId id = body->id;
    b2Vec2 value = {x, y};
    b2Pos point = {px, py};
    switch (op)
    {
        case 0: b2Body_ApplyForce(id, value, point, wake != 0); break;
        case 1: b2Body_ApplyForceToCenter(id, value, wake != 0); break;
        case 2: b2Body_ApplyLinearImpulse(id, value, point, wake != 0); break;
        case 3: b2Body_ApplyLinearImpulseToCenter(id, value, wake != 0); break;
    }
}

EXPORT void b2v3_bodyTorque(Handle handle, int op, float value, int wake)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (!body)
    {
        return;
    }
    if (op == 0)
    {
        b2Body_ApplyTorque(body->id, value, wake != 0);
    }
    else
    {
        b2Body_ApplyAngularImpulse(body->id, value, wake != 0);
    }
}

EXPORT void b2v3_bodyReadCenter(Handle handle, int isLocal, float* out)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (body)
    {
        writeVec(out, isLocal ? b2Body_GetLocalCenter(body->id) : b2Body_GetWorldCenter(body->id));
    }
}

// Matches EPhysicsMaterialCombine2D. Encoded material IDs let Box2D compute
// pairs using only the two immutable values passed to its native callbacks.
enum
{
    MATERIAL_COMBINE_DEFAULT,
    MATERIAL_COMBINE_AVERAGE,
    MATERIAL_COMBINE_MINIMUM,
    MATERIAL_COMBINE_MULTIPLY,
    MATERIAL_COMBINE_MAXIMUM,
    MATERIAL_COMBINE_BITS = 3,
    MATERIAL_COMBINE_MASK = (1 << MATERIAL_COMBINE_BITS) - 1
};

static float combineSurfaceCoefficients(float a, float b, uint64_t mode, bool friction)
{
    switch (mode)
    {
        case MATERIAL_COMBINE_AVERAGE: return 0.5f * a + 0.5f * b;
        case MATERIAL_COMBINE_MINIMUM: return fminf(a, b);
        case MATERIAL_COMBINE_MULTIPLY: return a * b;
        case MATERIAL_COMBINE_MAXIMUM: return fmaxf(a, b);
        default: return friction ? sqrtf(a * b) : fmaxf(a, b);
    }
}

static uint64_t selectMaterialMode(uint64_t a, uint64_t b, int shift)
{
    uint64_t modeA = (a >> shift) & MATERIAL_COMBINE_MASK;
    uint64_t modeB = (b >> shift) & MATERIAL_COMBINE_MASK;
    return modeA > modeB ? modeA : modeB;
}

static float mixSurfaceFriction(float a, uint64_t materialA, float b, uint64_t materialB)
{
    return combineSurfaceCoefficients(a, b, selectMaterialMode(materialA, materialB, 0), true);
}

static float mixSurfaceRestitution(float a, uint64_t materialA, float b, uint64_t materialB)
{
    return combineSurfaceCoefficients(a, b, selectMaterialMode(materialA, materialB, MATERIAL_COMBINE_BITS), false);
}

EXPORT void b2v3_shapeSetMaterial(Handle handle, float rollingResistance, float tangentSpeed,
    int frictionCombine, int restitutionCombine)
{
    Shape* shape = getObject(handle, SHAPE_HANDLE);
    if (!shape)
    {
        return;
    }
    b2SurfaceMaterial material = b2Shape_GetSurfaceMaterial(shape->id);
    material.rollingResistance = rollingResistance;
    material.tangentSpeed = tangentSpeed;
    material.userMaterialId = (uint64_t)frictionCombine | ((uint64_t)restitutionCombine << MATERIAL_COMBINE_BITS);
    b2Shape_SetSurfaceMaterial(shape->id, &material);

    b2WorldId world = b2Shape_GetWorld(shape->id);
    if (frictionCombine != MATERIAL_COMBINE_DEFAULT)
    {
        b2World_SetFrictionCallback(world, mixSurfaceFriction);
    }
    if (restitutionCombine != MATERIAL_COMBINE_DEFAULT)
    {
        b2World_SetRestitutionCallback(world, mixSurfaceRestitution);
    }
}

EXPORT void b2v3_shapeReadPairMaterial(Handle a, Handle b, float* out)
{
    Shape* shapeA = getObject(a, SHAPE_HANDLE);
    Shape* shapeB = getObject(b, SHAPE_HANDLE);
    if (!shapeA || !shapeB)
    {
        return;
    }
    b2SurfaceMaterial materialA = b2Shape_GetSurfaceMaterial(shapeA->id);
    b2SurfaceMaterial materialB = b2Shape_GetSurfaceMaterial(shapeB->id);
    out[0] = mixSurfaceFriction(materialA.friction, materialA.userMaterialId, materialB.friction, materialB.userMaterialId);
    out[1] = mixSurfaceRestitution(materialA.restitution, materialA.userMaterialId, materialB.restitution, materialB.userMaterialId);
    out[2] = materialA.tangentSpeed + materialB.tangentSpeed;
}

static b2ShapeDef makeShapeDef(float density, float friction, float restitution, int sensor,
    uint32_t category, uint32_t mask)
{
    b2ShapeDef def = b2DefaultShapeDef();
    def.density = density;
    def.material.friction = friction;
    def.material.restitution = restitution;
    def.isSensor = sensor != 0;
    def.filter.categoryBits = category;
    def.filter.maskBits = mask | queryCategory;
    def.enableSensorEvents = true;
    def.enableContactEvents = true;
    def.invokeContactCreation = true;
    return def;
}

static Handle trackShape(Body* body, b2ShapeId id)
{
    if (B2_IS_NULL(id))
    {
        return 0;
    }
    preserveDynamicMass(body->id);
    Shape* shape = resize(NULL, sizeof(*shape));
    *shape = (Shape){.id = id, .next = body->firstShape, .previous = &body->firstShape};
    if (body->firstShape)
    {
        body->firstShape->previous = &shape->next;
    }
    body->firstShape = shape;
    shape->handle = allocateHandle(shape, SHAPE_HANDLE);
    b2Shape_SetUserData(id, (void*)(uintptr_t)shape->handle);
    return shape->handle;
}

EXPORT Handle b2v3_shapeBox(Handle handle, float cx, float cy, float halfW, float halfH, float angle,
    float density, float friction, float restitution, int sensor, uint32_t category, uint32_t mask)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (!body || halfW <= 0 || halfH <= 0)
    {
        return 0;
    }
    b2ShapeDef def = makeShapeDef(density, friction, restitution, sensor, category, mask);
    b2Polygon polygon = b2MakeOffsetBox(halfW, halfH, (b2Vec2){cx, cy}, authoredRotation(angle));
    return trackShape(body, b2CreatePolygonShape(body->id, &def, &polygon));
}

EXPORT Handle b2v3_shapeCircle(Handle handle, float cx, float cy, float radius,
    float density, float friction, float restitution, int sensor, uint32_t category, uint32_t mask)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (!body || radius <= 0)
    {
        return 0;
    }
    b2ShapeDef def = makeShapeDef(density, friction, restitution, sensor, category, mask);
    b2Circle circle = {{cx, cy}, radius};
    return trackShape(body, b2CreateCircleShape(body->id, &def, &circle));
}

EXPORT Handle b2v3_shapeCapsule(Handle handle, float x1, float y1, float x2, float y2, float radius,
    float density, float friction, float restitution, int sensor, uint32_t category, uint32_t mask)
{
    Body* body = getObject(handle, BODY_HANDLE);
    b2Capsule capsule = {{x1, y1}, {x2, y2}, radius};
    if (!body || !isfinite(radius) || radius <= 0 ||
        !b2IsValidVec2(capsule.center1) || !b2IsValidVec2(capsule.center2))
    {
        return 0;
    }
    b2ShapeDef def = makeShapeDef(density, friction, restitution, sensor, category, mask);
    if (b2DistanceSquared(capsule.center1, capsule.center2) <= B2_LINEAR_SLOP * B2_LINEAR_SLOP)
    {
        // Box2D rejects capsules with coincident or nearly coincident endpoints.
        b2Circle circle = {b2Lerp(capsule.center1, capsule.center2, 0.5f), radius};
        return trackShape(body, b2CreateCircleShape(body->id, &def, &circle));
    }
    return trackShape(body, b2CreateCapsuleShape(body->id, &def, &capsule));
}

EXPORT Handle b2v3_shapePolygon(Handle handle, const float* points, int pointCount,
    float density, float friction, float restitution, int sensor, uint32_t category, uint32_t mask)
{
    Body* body = getObject(handle, BODY_HANDLE);
    if (!body || pointCount < 3 || pointCount > B2_MAX_POLYGON_VERTICES)
    {
        return 0;
    }
    b2Vec2 vertices[B2_MAX_POLYGON_VERTICES];
    for (int i = 0; i < pointCount; i++)
    {
        vertices[i] = (b2Vec2){points[2 * i], points[2 * i + 1]};
    }
    b2Hull hull = b2ComputeHull(vertices, pointCount);
    if (hull.count < 3)
    {
        return 0;
    }
    b2ShapeDef def = makeShapeDef(density, friction, restitution, sensor, category, mask);
    b2Polygon polygon = b2MakePolygon(&hull, 0);
    return trackShape(body, b2CreatePolygonShape(body->id, &def, &polygon));
}

EXPORT void b2v3_shapeDestroy(Handle handle)
{
    Shape* shape = getObject(handle, SHAPE_HANDLE);
    if (shape)
    {
        b2BodyId body = b2Shape_GetBody(shape->id);
        b2DestroyShape(shape->id, true);
        preserveDynamicMass(body);
        forgetShape(shape);
    }
}

EXPORT void b2v3_shapeSetFilter(Handle handle, uint32_t category, uint32_t mask)
{
    Shape* shape = getObject(handle, SHAPE_HANDLE);
    if (shape)
    {
        b2Filter filter = b2Shape_GetFilter(shape->id);
        filter.categoryBits = category;
        filter.maskBits = mask | queryCategory;
        b2Shape_SetFilter(shape->id, filter);
    }
}

EXPORT void b2v3_shapeEnableHitEvents(Handle handle, int enabled)
{
    Shape* shape = getObject(handle, SHAPE_HANDLE);
    if (shape)
    {
        b2Shape_EnableHitEvents(shape->id, enabled != 0);
    }
}

EXPORT void b2v3_shapeReadAABB(Handle handle, float* out)
{
    Shape* shape = getObject(handle, SHAPE_HANDLE);
    if (shape)
    {
        b2AABB bounds = b2Shape_GetBounds(shape->id);
        writeVec(out, bounds.lowerBound);
        writeVec(out + 2, bounds.upperBound);
    }
}

EXPORT int b2v3_shapeTestPoint(Handle handle, float x, float y)
{
    Shape* shape = getObject(handle, SHAPE_HANDLE);
    return shape && b2Shape_TestPoint(shape->id, (b2Pos){x, y});
}

static Handle trackJoint(World* world, b2JointId id)
{
    if (B2_IS_NULL(id))
    {
        return 0;
    }
    Joint* joint = resize(NULL, sizeof(*joint));
    *joint = (Joint){.id = id, .next = world->firstJoint, .previous = &world->firstJoint};
    if (world->firstJoint)
    {
        world->firstJoint->previous = &joint->next;
    }
    world->firstJoint = joint;
    joint->handle = allocateHandle(joint, JOINT_HANDLE);
    b2Joint_SetUserData(id, (void*)(uintptr_t)joint->handle);
    return joint->handle;
}

static void setJointFrames(b2JointDef* def, b2BodyId bodyA, b2BodyId bodyB, b2Transform frameA,
    b2Transform frameB, int collideConnected)
{
    def->bodyIdA = bodyA;
    def->bodyIdB = bodyB;
    def->localFrameA = frameA;
    def->localFrameB = frameB;
    def->collideConnected = collideConnected != 0;
}

EXPORT Handle b2v3_jointCreate(int kind, Handle bodyA, Handle bodyB, float ax, float ay, float bx,
    float by, float angleA, float angleB, int collideConnected, const float* p)
{
    Body* a = getObject(bodyA, BODY_HANDLE);
    Body* b = getObject(bodyB, BODY_HANDLE);
    if (!a || !b || a == b || a->world != b->world)
    {
        return 0;
    }
    World* world = a->world;
    b2Transform frameA = {{ax, ay}, authoredRotation(angleA)};
    b2Transform frameB = {{bx, by}, authoredRotation(angleB)};
    b2JointId id = b2_nullJointId;
    switch (kind)
    {
        case 0:
        case 1:
        {
            b2DistanceJointDef def = b2DefaultDistanceJointDef();
            setJointFrames(&def.base, a->id, b->id, frameA, frameB, collideConnected);
            def.length = p[0];
            if (kind == 0)
            {
                // In v3 the limit is only used on a distance joint with
                // springs enabled. Zero hertz disables the spring force.
                def.enableSpring = true;
                def.hertz = 0;
                def.enableLimit = true;
                def.minLength = 0;
                def.maxLength = p[0];
            }
            else
            {
                def.enableSpring = p[1] > 0;
                def.hertz = p[1];
                def.dampingRatio = p[2];
            }
            id = b2CreateDistanceJoint(world->id, &def);
            break;
        }
        case 2:
        {
            b2WeldJointDef def = b2DefaultWeldJointDef();
            setJointFrames(&def.base, a->id, b->id, frameA, frameB, collideConnected);
            def.angularHertz = p[0];
            def.angularDampingRatio = p[1];
            id = b2CreateWeldJoint(world->id, &def);
            break;
        }
        case 3:
        {
            b2RevoluteJointDef def = b2DefaultRevoluteJointDef();
            setJointFrames(&def.base, a->id, b->id, frameA, frameB, collideConnected);
            const float maxAngle = 0.99f * B2_PI;
            def.enableLimit = p[0] != 0;
            def.lowerAngle = b2ClampFloat(b2MinFloat(p[1], p[2]), -maxAngle, maxAngle);
            def.upperAngle = b2ClampFloat(b2MaxFloat(p[1], p[2]), -maxAngle, maxAngle);
            def.enableMotor = p[3] != 0;
            def.motorSpeed = p[4];
            def.maxMotorTorque = p[5];
            id = b2CreateRevoluteJoint(world->id, &def);
            break;
        }
        case 4:
        {
            b2PrismaticJointDef def = b2DefaultPrismaticJointDef();
            setJointFrames(&def.base, a->id, b->id, frameA, frameB, collideConnected);
            def.enableLimit = p[0] != 0;
            def.lowerTranslation = b2MinFloat(p[1], p[2]);
            def.upperTranslation = b2MaxFloat(p[1], p[2]);
            def.enableMotor = p[3] != 0;
            def.motorSpeed = p[4];
            def.maxMotorForce = p[5];
            id = b2CreatePrismaticJoint(world->id, &def);
            break;
        }
        case 5:
        {
            b2WheelJointDef def = b2DefaultWheelJointDef();
            setJointFrames(&def.base, a->id, b->id, frameA, frameB, collideConnected);
            def.enableSpring = p[0] > 0;
            def.hertz = p[0];
            def.dampingRatio = p[1];
            def.enableMotor = p[2] != 0;
            def.motorSpeed = p[3];
            def.maxMotorTorque = p[4];
            id = b2CreateWheelJoint(world->id, &def);
            break;
        }
    }
    return trackJoint(world, id);
}

EXPORT void b2v3_jointSetCollideConnected(Handle handle, int collideConnected)
{
    Joint* joint = getObject(handle, JOINT_HANDLE);
    if (joint && b2Joint_IsValid(joint->id))
    {
        b2Joint_SetCollideConnected(joint->id, collideConnected != 0);
    }
}

EXPORT void b2v3_jointSetBreakThresholds(Handle handle, float force, float torque)
{
    Joint* joint = getObject(handle, JOINT_HANDLE);
    if (joint && b2Joint_IsValid(joint->id))
    {
        b2Joint_SetForceThreshold(joint->id, force > 0 ? force : FLT_MAX);
        b2Joint_SetTorqueThreshold(joint->id, torque > 0 ? torque : FLT_MAX);
    }
}

EXPORT void b2v3_jointDestroy(Handle handle)
{
    Joint* joint = getObject(handle, JOINT_HANDLE);
    if (joint)
    {
        if (b2Joint_IsValid(joint->id))
        {
            b2DestroyJoint(joint->id);
        }
        forgetJoint(joint);
    }
}
