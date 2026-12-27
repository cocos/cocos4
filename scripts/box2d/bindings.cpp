// Only scalar values and the records defined here cross the Wasm boundary.
// Box2D owns its internal layouts. Do not expose pointers to live simulation data.
#include <box2d/box2d.h>
#include <emscripten/emscripten.h>
#include <cmath>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <ctime>
#include <cstdlib>

namespace {
using Word = uint32_t;

// Split the public Box2D handle into two words so the JS host needs no BigInt.
// The low word includes the world and generation, even when a slot is reused.
struct Handle {
    Word index;
    Word revision;

    explicit Handle(uint64_t id) : index(id >> 32), revision(id) {}
};

b2BodyId body(Word index, Word revision) {
    return b2LoadBodyId((uint64_t{index} << 32) | revision);
}

b2ShapeId shape(Word index, Word revision) {
    return b2LoadShapeId((uint64_t{index} << 32) | revision);
}

// Short results are copied by the caller before the next synchronous call.
// The same space holds up to eight (x, z) points for a shape cast.
double values[2 * B2_MAX_POLYGON_VERTICES];

void store(Handle id) {
    values[0] = id.index;
    values[1] = id.revision;
}

// Reuse storage per world for variable-length results. JS snapshots the
// records before dispatching events, which may destroy bodies or grow memory.
struct Buffer {
    void *data{};
    size_t capacity{};

    ~Buffer() { std::free(data); }

    template <class T>
    T *reserve(size_t count) {
        if (count > SIZE_MAX / sizeof(T)) {
            __builtin_trap();
        }
        const size_t bytes = count * sizeof(T);
        if (bytes > capacity) {
            capacity = bytes > capacity * 2 ? bytes : capacity * 2;
            data = std::realloc(data, capacity);
            if (!data) {
                __builtin_trap();
            }
        }
        return static_cast<T *>(data);
    }
};

struct WorldBuffers {
    Buffer results;
    Buffer drives;
};

WorldBuffers *buffers(b2WorldId world) {
    return static_cast<WorldBuffers *>(b2World_GetUserData(world));
}

// A zero collision mask must still allow ray and shape queries. Keep the
// extra bit outside the 32 collision groups supported by the engine.
constexpr uint64_t QUERY_BIT = uint64_t{1} << 32;

b2Filter makeFilter(Word category, Word mask) {
    return {category, mask ? mask : QUERY_BIT, 0};
}

struct Pose {
    Handle id;
    float x, z, cosine, sine;
};

struct Drive {
    Handle id;
    b2Vec2 velocity;
};

struct Pair {
    Handle a, b;
    Word contact[3];
};

static_assert(sizeof(Pose) == 6 * sizeof(Word));
static_assert(sizeof(Drive) == 4 * sizeof(Word));
static_assert(sizeof(Pair) == 7 * sizeof(Word));

template <typename Event>
Pair contactPair(const Event &event) {
    Pair pair{Handle(b2StoreShapeId(event.shapeIdA)), Handle(b2StoreShapeId(event.shapeIdB)), {}};
    b2StoreContactId(event.contactId, pair.contact);
    return pair;
}

template <typename Event>
Pair sensorPair(const Event &event) {
    return {Handle(b2StoreShapeId(event.sensorShapeId)), Handle(b2StoreShapeId(event.visitorShapeId)), {}};
}
} // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE double *scratch() {
    return values;
}

EMSCRIPTEN_KEEPALIVE Word createWorld(float gx, float gz, bool sleep) {
    auto def = b2DefaultWorldDef();
    def.gravity = {gx, gz};
    def.enableSleep = sleep;
    def.enableContinuous = true;
    // Box2D uses a strict comparison. Match Bullet's threshold at 0.2f.
    def.restitutionThreshold = 0.19999998807907104F;
    def.restitutionCallback = [](float a, uint64_t, float b, uint64_t) { return a * b; };
    const auto world = b2CreateWorld(&def);
    if (B2_IS_NON_NULL(world)) {
        b2World_SetUserData(world, new WorldBuffers());
    }
    return b2StoreWorldId(world);
}

EMSCRIPTEN_KEEPALIVE void destroyWorld(Word id) {
    const auto world = b2LoadWorldId(id);
    if (b2World_IsValid(world)) {
        delete buffers(world);
        b2DestroyWorld(world);
    }
}

EMSCRIPTEN_KEEPALIVE void setGravity(Word id, float x, float z) {
    b2World_SetGravity(b2LoadWorldId(id), {x, z});
}

EMSCRIPTEN_KEEPALIVE void enableSleeping(Word id, bool enabled) {
    b2World_EnableSleeping(b2LoadWorldId(id), enabled);
}

EMSCRIPTEN_KEEPALIVE Drive *reserveDrives(Word id, Word count) {
    return buffers(b2LoadWorldId(id))->drives.reserve<Drive>(count);
}

EMSCRIPTEN_KEEPALIVE Pose *step(Word id, float dt, int substeps, Word count) {
    const auto world = b2LoadWorldId(id);
    auto *storage = buffers(world);
    auto *drives = static_cast<Drive *>(storage->drives.data);
    // Only the internal node targets are batched. Read the current velocity
    // after all user operations and reuse the input slots for restoration.
    for (Word i = 0; i < count; ++i) {
        auto &drive = drives[i];
        const auto b = body(drive.id.index, drive.id.revision);
        const auto target = drive.velocity;
        drive.velocity = b2Body_GetLinearVelocity(b);
        b2Body_SetLinearVelocity(b, target);
    }
    b2World_Step(world, dt, substeps);
    const auto events = b2World_GetBodyEvents(world);
    auto *poses = storage->results.reserve<Pose>(events.moveCount);
    for (int i = 0; i < events.moveCount; ++i) {
        const auto &move = events.moveEvents[i];
        const auto &t = move.transform;
        poses[i] = {Handle(b2StoreBodyId(move.bodyId)), t.p.x, t.p.y, t.q.c, t.q.s};
    }
    // Publish the same snapshot as the scalar path, with velocities already
    // restored by the time a transform listener can change them.
    for (Word i = 0; i < count; ++i) {
        const auto &drive = drives[i];
        b2Body_SetLinearVelocity(body(drive.id.index, drive.id.revision), drive.velocity);
    }
    values[0] = events.moveCount;
    return poses;
}

EMSCRIPTEN_KEEPALIVE void createBody(Word world, int type, float x, float z, float c, float s,
                                     float linearDamping, float angularDamping, float gravityScale,
                                     bool bullet, bool sleep, bool lockX, bool lockZ, bool fixedRotation) {
    auto def = b2DefaultBodyDef();
    def.type = static_cast<b2BodyType>(type);
    def.position = {x, z};
    def.rotation = {c, s};
    def.linearDamping = linearDamping;
    def.angularDamping = angularDamping;
    def.gravityScale = gravityScale;
    def.isBullet = bullet;
    def.enableSleep = sleep;
    def.motionLocks = {lockX, lockZ, fixedRotation};
    store(Handle(b2StoreBodyId(b2CreateBody(b2LoadWorldId(world), &def))));
}

EMSCRIPTEN_KEEPALIVE void destroyBody(Word i, Word r) {
    b2DestroyBody(body(i, r));
}

EMSCRIPTEN_KEEPALIVE void setTransform(Word i, Word r, float x, float z, float c, float s) {
    b2Body_SetTransform(body(i, r), {x, z}, {c, s});
}

EMSCRIPTEN_KEEPALIVE void getLinearVelocity(Word i, Word r) {
    const auto v = b2Body_GetLinearVelocity(body(i, r));
    values[0] = v.x;
    values[1] = v.y;
}

EMSCRIPTEN_KEEPALIVE void setLinearVelocity(Word i, Word r, float x, float z) {
    b2Body_SetLinearVelocity(body(i, r), {x, z});
}

EMSCRIPTEN_KEEPALIVE void setMotionLocks(Word i, Word r, bool x, bool z, bool yaw) {
    b2Body_SetMotionLocks(body(i, r), {x, z, yaw});
}

EMSCRIPTEN_KEEPALIVE void enableBody(Word i, Word r, bool enabled) {
    const auto id = body(i, r);
    if (enabled) {
        b2Body_Enable(id);
    } else {
        b2Body_Disable(id);
    }
}

EMSCRIPTEN_KEEPALIVE void setBodyType(Word i, Word r, int type) {
    b2Body_SetType(body(i, r), static_cast<b2BodyType>(type));
}

EMSCRIPTEN_KEEPALIVE void setMass(Word i, Word r, double mass, double inertia) {
    const auto id = body(i, r);
    auto data = b2Body_GetMassData(id);
    if (inertia > 0) {
        data.rotationalInertia = static_cast<float>(inertia);
    } else if (data.mass > 0 && data.rotationalInertia > 0) {
        data.rotationalInertia *= mass / data.mass;
    }
    data.mass = static_cast<float>(mass);
    b2Body_SetMassData(id, data);
}

EMSCRIPTEN_KEEPALIVE void applyForce(Word i, Word r, float x, float z, double offsetX, double offsetZ) {
    const auto id = body(i, r);
    if (offsetX == 0 && offsetZ == 0) {
        b2Body_ApplyForceToCenter(id, {x, z}, true);
    } else {
        const auto center = b2Body_GetWorldCenter(id);
        const b2Vec2 point{static_cast<float>(center.x + offsetX), static_cast<float>(center.y + offsetZ)};
        b2Body_ApplyForce(id, {x, z}, point, true);
    }
}

EMSCRIPTEN_KEEPALIVE void applyImpulse(Word i, Word r, float x, float z, float angular) {
    const auto id = body(i, r);
    b2Body_ApplyLinearImpulseToCenter(id, {x, z}, true);
    if (angular != 0) {
        b2Body_ApplyAngularImpulse(id, angular, true);
    }
}

EMSCRIPTEN_KEEPALIVE void applyTorque(Word i, Word r, float torque) {
    b2Body_ApplyTorque(body(i, r), torque, true);
}

EMSCRIPTEN_KEEPALIVE void setAwake(Word i, Word r, bool awake) { b2Body_SetAwake(body(i, r), awake); }
EMSCRIPTEN_KEEPALIVE bool isAwake(Word i, Word r) { return b2Body_IsAwake(body(i, r)); }
EMSCRIPTEN_KEEPALIVE void clearForces(Word i, Word r) { b2Body_ClearForces(body(i, r)); }
EMSCRIPTEN_KEEPALIVE void enableBodySleep(Word i, Word r, bool sleep) { b2Body_EnableSleeping(body(i, r), sleep); }
EMSCRIPTEN_KEEPALIVE void setSleepThreshold(Word i, Word r, float v) { b2Body_SetSleepThreshold(body(i, r), v); }
EMSCRIPTEN_KEEPALIVE void setBullet(Word i, Word r, bool v) { b2Body_SetBullet(body(i, r), v); }
EMSCRIPTEN_KEEPALIVE void setGravityScale(Word i, Word r, float v) { b2Body_SetGravityScale(body(i, r), v); }
EMSCRIPTEN_KEEPALIVE void setLinearDamping(Word i, Word r, float v) { b2Body_SetLinearDamping(body(i, r), v); }
EMSCRIPTEN_KEEPALIVE void setAngularDamping(Word i, Word r, float v) { b2Body_SetAngularDamping(body(i, r), v); }
EMSCRIPTEN_KEEPALIVE void setAngularVelocity(Word i, Word r, float v) { b2Body_SetAngularVelocity(body(i, r), v); }
EMSCRIPTEN_KEEPALIVE float getAngularVelocity(Word i, Word r) { return b2Body_GetAngularVelocity(body(i, r)); }

EMSCRIPTEN_KEEPALIVE void createShape(Word i, Word r, bool circle, float hx, float hz, float x, float z,
                                      float friction, float restitution, bool sensor, Word category, Word mask, bool contacts) {
    const auto id = body(i, r);
    auto def = b2DefaultShapeDef();
    def.material.friction = friction;
    def.material.restitution = restitution;
    def.isSensor = sensor;
    def.density = sensor ? 0.0F : 1.0F;
    def.filter = makeFilter(category, mask);
    def.enableContactEvents = contacts;
    // Box2D requires both the sensor and the visitor to opt in.
    def.enableSensorEvents = true;
    if (circle) {
        const b2Circle disk{{x, z}, hx};
        store(Handle(b2StoreShapeId(b2CreateCircleShape(id, &def, &disk))));
    } else {
        const auto box = b2MakeOffsetBox(hx, hz, {x, z}, b2Rot_identity);
        store(Handle(b2StoreShapeId(b2CreatePolygonShape(id, &def, &box))));
    }
}

EMSCRIPTEN_KEEPALIVE void destroyShape(Word i, Word r, bool updateMass) {
    b2DestroyShape(shape(i, r), updateMass);
}

EMSCRIPTEN_KEEPALIVE void setGeometry(Word i, Word r, bool circle, float hx, float hz, float x, float z) {
    const auto id = shape(i, r);
    if (circle) {
        const b2Circle disk{{x, z}, hx};
        b2Shape_SetCircle(id, &disk);
    } else {
        const auto box = b2MakeOffsetBox(hx, hz, {x, z}, b2Rot_identity);
        b2Shape_SetPolygon(id, &box);
    }
    b2Body_UpdateMassFromShapes(b2Shape_GetBody(id));
}

EMSCRIPTEN_KEEPALIVE void setSurface(Word i, Word r, float friction, float restitution) {
    const auto id = shape(i, r);
    b2Shape_SetFriction(id, friction);
    b2Shape_SetRestitution(id, restitution);
}

EMSCRIPTEN_KEEPALIVE void setFilter(Word i, Word r, Word category, Word mask) {
    b2Shape_SetFilter(shape(i, r), makeFilter(category, mask));
}

EMSCRIPTEN_KEEPALIVE void enableContacts(Word i, Word r, bool enabled) {
    b2Shape_EnableContactEvents(shape(i, r), enabled);
}

EMSCRIPTEN_KEEPALIVE bool hasContacts(Word i, Word r) {
    const auto id = shape(i, r);
    b2ContactData contact;
    return b2Shape_GetContactCapacity(id) && b2Shape_GetContactData(id, &contact, 1) == 1;
}

EMSCRIPTEN_KEEPALIVE Pair *readEvents(Word id, bool sensor) {
    const auto world = b2LoadWorldId(id);
    const auto copy = [world](const auto &events, auto convert) {
        const int count = events.beginCount + events.endCount;
        Pair *pairs = buffers(world)->results.reserve<Pair>(count);
        for (int i = 0; i < events.beginCount; ++i) {
            pairs[i] = convert(events.beginEvents[i]);
        }
        for (int i = 0; i < events.endCount; ++i) {
            pairs[i + events.beginCount] = convert(events.endEvents[i]);
        }
        values[0] = events.beginCount;
        values[1] = count;
        return pairs;
    };
    if (sensor) {
        return copy(b2World_GetSensorEvents(world), [](const auto &e) { return sensorPair(e); });
    }
    return copy(b2World_GetContactEvents(world), [](const auto &e) { return contactPair(e); });
}

EMSCRIPTEN_KEEPALIVE int readManifold(Word index, Word world, Word generation) {
    Word words[] = {index, world, generation};
    const auto id = b2LoadContactId(words);
    if (!b2Contact_IsValid(id)) {
        return 0;
    }
    const auto contact = b2Contact_GetData(id);
    const auto &m = contact.manifold;
    values[0] = m.normal.x;
    values[1] = m.normal.y;
    // In Box2D 3.2 anchors are relative to the center of mass, not the node.
    const auto a = b2Body_GetWorldCenter(b2Shape_GetBody(contact.shapeIdA));
    const auto b = b2Body_GetWorldCenter(b2Shape_GetBody(contact.shapeIdB));
    for (int i = 0; i < m.pointCount; ++i) {
        const auto &p = m.points[i];
        values[2 + 4 * i] = double(a.x) + p.anchorA.x;
        values[3 + 4 * i] = double(a.y) + p.anchorA.y;
        values[4 + 4 * i] = double(b.x) + p.anchorB.x;
        values[5 + 4 * i] = double(b.y) + p.anchorB.y;
    }
    return m.pointCount;
}
} // extern "C"

namespace {
struct Hit {
    double index, revision, x, z, nx, nz, fraction;
};
static_assert(sizeof(Hit) == 7 * sizeof(double));

struct Cast {
    Buffer *storage;
    double x, z, dx, dz;
    bool includeSensors, closest;
    double radius;
    b2ShapeProxy proxy{};
    int count{};

    // For an initial overlap Box2D reports no normal. Only block inward
    // motion, using the nearest face when the origin is inside a box.
    bool initialOverlap(b2ShapeId id, Hit &hit) const {
        const b2Vec2 origin{static_cast<float>(x), static_cast<float>(z)};
        const auto point = b2Shape_GetClosestPoint(id, origin);
        hit.x = point.x;
        hit.z = point.y;
        hit.nx = x - point.x;
        hit.nz = z - point.y;
        double len = std::sqrt(hit.nx * hit.nx + hit.nz * hit.nz);
        if (len > 1e-6) {
            if (b2Shape_TestPoint(id, origin)) {
                len = -len;
            }
            hit.nx /= len;
            hit.nz /= len;
        } else if (b2Shape_GetType(id) == b2_circleShape) {
            const auto circle = b2Shape_GetCircle(id);
            const auto center = b2Body_GetWorldPoint(b2Shape_GetBody(id), circle.center);
            hit.nx = x - center.x;
            hit.nz = z - center.y;
            len = std::sqrt(hit.nx * hit.nx + hit.nz * hit.nz);
            if (len < 1e-6) {
                return false;
            }
            hit.nx /= len;
            hit.nz /= len;
            hit.x = x + (circle.radius - len) * hit.nx;
            hit.z = z + (circle.radius - len) * hit.nz;
        } else {
            const auto box = b2Shape_GetPolygon(id);
            const auto t = b2Body_GetTransform(b2Shape_GetBody(id));
            double depth = INFINITY;
            for (int i = 0; i < box.count; ++i) {
                const auto n = box.normals[i];
                const auto v = box.vertices[i];
                const double nx = double(t.q.c) * n.x - double(t.q.s) * n.y;
                const double nz = double(t.q.s) * n.x + double(t.q.c) * n.y;
                const double d = double(v.x) * n.x + double(v.y) * n.y - (x - t.p.x) * nx - (z - t.p.y) * nz;
                if (d < depth || (d == depth && dx * nx + dz * nz > dx * hit.nx + dz * hit.nz)) {
                    depth = d;
                    hit.nx = nx;
                    hit.nz = nz;
                }
            }
            hit.x = x + depth * hit.nx;
            hit.z = z + depth * hit.nz;
        }
        return hit.nx * dx + hit.nz * dz < 0;
    }

    // Recover the actual time of impact from the support point. Box2D
    // deliberately leaves a small gap when advancing a shape.
    double sweepFraction(const Hit &hit) const {
        const double speed = dx * hit.nx + dz * hit.nz;
        if (speed >= 0) {
            return hit.fraction;
        }
        double support = INFINITY;
        for (int i = 0; i < proxy.count; ++i) {
            const auto p = proxy.points[i];
            support = std::fmin(support, p.x * hit.nx + p.y * hit.nz);
        }
        const double d = (hit.x - x) * hit.nx + (hit.z - z) * hit.nz;
        return std::fmax(0.0, (d - support + radius) / speed);
    }

    static float collect(b2ShapeId id, b2Vec2 p, b2Vec2 n, float fraction, void *context) {
        auto &cast = *static_cast<Cast *>(context);
        if (!cast.includeSensors && b2Shape_IsSensor(id)) {
            return -1;
        }
        const Handle handle(b2StoreShapeId(id));
        Hit hit{double(handle.index), double(handle.revision), p.x, p.y, n.x, n.y, fraction};
        if (fraction == 0) {
            if (!cast.proxy.count || !cast.initialOverlap(id, hit)) {
                return -1;
            }
        } else if (cast.proxy.count) {
            hit.fraction = cast.sweepFraction(hit);
        }
        if (hit.fraction >= 1) {
            return -1;
        }
        if (cast.closest) {
            auto *out = cast.storage->reserve<Hit>(1);
            if (cast.count && out->fraction <= hit.fraction) {
                return -1;
            }
            *out = hit;
            cast.count = 1;
            return fraction;
        }
        auto *out = cast.storage->reserve<Hit>(cast.count + 1);
        out[cast.count++] = hit;
        return 1;
    }
};
} // namespace

extern "C" EMSCRIPTEN_KEEPALIVE void *cast(Word id, double x, double z, double dx, double dz, Word mask,
                                          bool includeSensors, bool closest, int count, double radius) {
    const auto world = b2LoadWorldId(id);
    Cast query{&buffers(world)->results, x, z, dx, dz, includeSensors, closest, radius};
    const b2Vec2 origin{static_cast<float>(x), static_cast<float>(z)};
    const b2Vec2 delta{static_cast<float>(dx), static_cast<float>(dz)};
    const b2QueryFilter filter{QUERY_BIT | UINT32_MAX, mask};
    if (count > 0 && count <= B2_MAX_POLYGON_VERTICES) {
        query.proxy.count = count;
        query.proxy.radius = static_cast<float>(radius);
        for (int i = 0; i < count; ++i) {
            query.proxy.points[i] = {static_cast<float>(values[2 * i]), static_cast<float>(values[2 * i + 1])};
        }
        b2World_CastShape(world, origin, &query.proxy, delta, filter, Cast::collect, &query);
    } else {
        b2World_CastRay(world, origin, delta, filter, Cast::collect, &query);
    }
    values[0] = query.count;
    return query.storage->data;
}

// Keep the JS imports scalar. Standalone WASI clock_time_get would require
// an i64 parameter, which older mini-game hosts cannot pass to JS.
extern "C" {
__attribute__((import_name("now"))) double box2dNow();
__attribute__((import_name("warn"))) void box2dWarn(const char *message);

int __wrap_clock_gettime(clockid_t, struct timespec *ts) {
    const double ms = box2dNow();
    ts->tv_sec = static_cast<time_t>(ms * 0.001);
    ts->tv_nsec = static_cast<long>((ms - ts->tv_sec * 1000.0) * 1.e6);
    return 0;
}

void __wrap_b2Log(const char *fmt, ...) {
    va_list args;
    va_start(args, fmt);
    char buf[512];
    std::vsnprintf(buf, sizeof buf, fmt, args);
    va_end(args);
    box2dWarn(buf);
}
}
