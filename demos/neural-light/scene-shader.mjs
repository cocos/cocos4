// Coordinates are shared with the offline Cornell-room radiosity trainer.
// The fragment shader consumes *outgoing* patch radiance, already multiplied
// by the surface reflectance during training.
export const sceneVertexShader = `
void main() {
    const vec2 vertices[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
    gl_Position = vec4(vertices[gl_VertexIndex], 0.0, 1.0);
}
`;

export const sceneFragmentShader = `
layout(set = 0, binding = 0, std140) uniform DisplayParams {
    vec4 light;  // Position xyz and radius.
    vec4 energy; // Linear RGB and radiant intensity.
    vec4 frame;  // Width, height, exposure, and display mode.
} display;

layout(set = 0, binding = 1, std430) readonly buffer PatchRadiance {
    vec4 irradiance[];
};

layout(location = 0) out vec4 outColor;

const vec3 cameraOrigin = vec3(0.0, 1.0, 3.6);
const float cameraTanHalfFov = 1.0 / 2.8;
const vec3 tallMin = vec3(-0.68, 0.0, -0.53);
const vec3 tallMax = vec3(-0.14, 0.82, 0.07);
const vec3 shortMin = vec3(0.12, 0.0, -0.05);
const vec3 shortMax = vec3(0.67, 0.43, 0.52);
const float rayBias = 0.001;
const float farDistance = 1000.0;
const float reciprocalPi = 0.318309886;
const int patchGrid = 8;

struct Hit {
    float distance;
    vec3 normal;
    vec2 uv;
    int surface;
};

vec3 surfaceAlbedo(int surface) {
    if (surface == 3) {
        return vec3(0.63, 0.065, 0.045);
    }
    if (surface == 4) {
        return vec3(0.12, 0.55, 0.105);
    }
    return vec3(0.72, 0.71, 0.65);
}

vec3 reciprocalDirection(vec3 direction) {
    // A finite reciprocal keeps rays parallel to a slab well-defined on edges.
    vec3 axisSign = mix(vec3(1.0), vec3(-1.0), lessThan(direction, vec3(0.0)));
    return axisSign / max(abs(direction), vec3(0.000001));
}

void intersectBox(
    vec3 origin, vec3 inverseDirection, vec3 low, vec3 high,
    out vec3 entry, out float nearDistance, out float farDistanceBox
) {
    vec3 first = (low - origin) * inverseDirection;
    vec3 second = (high - origin) * inverseDirection;
    entry = min(first, second);
    vec3 exit = max(first, second);
    nearDistance = max(entry.x, max(entry.y, entry.z));
    farDistanceBox = min(exit.x, min(exit.y, exit.z));
}

void visitRoomFace(vec3 origin, vec3 direction, int surface, inout Hit hit) {
    vec3 normal;
    float plane;
    if (surface == 0) {
        normal = vec3(0.0, 1.0, 0.0);
        plane = 0.0;
    } else if (surface == 1) {
        normal = vec3(0.0, -1.0, 0.0);
        plane = -2.0;
    } else if (surface == 2) {
        normal = vec3(0.0, 0.0, 1.0);
        plane = -1.0;
    } else if (surface == 3) {
        normal = vec3(1.0, 0.0, 0.0);
        plane = -1.0;
    } else {
        normal = vec3(-1.0, 0.0, 0.0);
        plane = -1.0;
    }
    float cosine = dot(direction, normal);
    if (cosine >= -0.000001) {
        return;
    }
    float distanceToFace = (plane - dot(origin, normal)) / cosine;
    if (distanceToFace <= 0.0 || distanceToFace >= hit.distance) {
        return;
    }
    vec3 point = origin + distanceToFace * direction;
    if (abs(point.x) > 1.00001 || abs(point.z) > 1.00001 || point.y < -0.00001 || point.y > 2.00001) {
        return;
    }
    vec2 uv;
    if (surface <= 1) {
        uv = (point.xz + 1.0) * 0.5;
    } else if (surface == 2) {
        uv = vec2((point.x + 1.0) * 0.5, point.y * 0.5);
    } else {
        uv = vec2((point.z + 1.0) * 0.5, point.y * 0.5);
    }
    hit = Hit(distanceToFace, normal, uv, surface);
}

void visitBox(
    vec3 origin, vec3 direction, vec3 inverseDirection,
    vec3 low, vec3 high, int firstSurface, inout Hit hit
) {
    vec3 entry;
    float nearDistance;
    float farDistanceBox;
    intersectBox(origin, inverseDirection, low, high, entry, nearDistance, farDistanceBox);
    if (nearDistance >= hit.distance || nearDistance >= farDistanceBox || nearDistance <= 0.0) {
        return;
    }
    vec3 local = (origin + nearDistance * direction - low) / (high - low);
    if (nearDistance == entry.x) {
        float signX = direction.x > 0.0 ? -1.0 : 1.0;
        int surface = firstSurface + (signX < 0.0 ? 0 : 1);
        hit = Hit(nearDistance, vec3(signX, 0.0, 0.0), local.zy, surface);
    } else if (nearDistance == entry.y) {
        if (direction.y < 0.0) {
            hit = Hit(nearDistance, vec3(0.0, 1.0, 0.0), local.xz, firstSurface + 2);
        }
    } else {
        float signZ = direction.z > 0.0 ? -1.0 : 1.0;
        int surface = firstSurface + (signZ < 0.0 ? 3 : 4);
        hit = Hit(nearDistance, vec3(0.0, 0.0, signZ), local.xy, surface);
    }
}

Hit traceScene(vec3 origin, vec3 direction) {
    Hit hit = Hit(farDistance, vec3(0.0), vec2(0.0), -1);
    for (int surface = 0; surface < 5; ++surface) {
        visitRoomFace(origin, direction, surface, hit);
    }
    vec3 inverseDirection = reciprocalDirection(direction);
    visitBox(origin, direction, inverseDirection, tallMin, tallMax, 5, hit);
    visitBox(origin, direction, inverseDirection, shortMin, shortMax, 10, hit);
    return hit;
}

bool shadowBox(vec3 origin, vec3 inverseDirection, float maxDistance, vec3 low, vec3 high) {
    vec3 entry;
    float nearDistance;
    float farDistanceBox;
    intersectBox(origin, inverseDirection, low, high, entry, nearDistance, farDistanceBox);
    return max(rayBias, nearDistance) < min(maxDistance - rayBias, farDistanceBox);
}

float visibleSphere(vec3 origin, vec3 direction, vec3 center, float radius) {
    vec3 offset = origin - center;
    float alongRay = dot(offset, direction);
    float discriminant = alongRay * alongRay - dot(offset, offset) + radius * radius;
    if (discriminant < 0.0) {
        return farDistance;
    }
    float nearDistance = -alongRay - sqrt(discriminant);
    return nearDistance > 0.0 ? nearDistance : farDistance;
}

float directIrradiance(vec3 point, vec3 normal) {
    const vec2 diskSamples[8] = vec2[8](
        vec2(-0.303, 0.147), vec2(0.166, -0.541), vec2(0.494, 0.227), vec2(-0.686, -0.279),
        vec2(0.152, 0.749), vec2(0.868, -0.291), vec2(-0.443, 0.732), vec2(-0.321, -0.866)
    );
    vec3 origin = point + normal * rayBias;
    vec3 center = display.light.xyz - origin;
    vec3 centerDirection = normalize(center);
    vec3 up = abs(centerDirection.y) < 0.96 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0);
    vec3 tangent = normalize(cross(up, centerDirection));
    vec3 bitangent = cross(centerDirection, tangent);
    float radius = max(display.light.w, rayBias);
    float total = 0.0;
    for (int index = 0; index < 8; ++index) {
        vec2 disk = diskSamples[index];
        vec3 toLight = center + radius * (tangent * disk.x + bitangent * disk.y);
        float lightDistance = length(toLight);
        vec3 direction = toLight / max(lightDistance, rayBias);
        float cosine = dot(normal, direction);
        if (cosine > 0.0) {
            vec3 inverseDirection = reciprocalDirection(direction);
            bool visible = !shadowBox(origin, inverseDirection, lightDistance, tallMin, tallMax)
                && !shadowBox(origin, inverseDirection, lightDistance, shortMin, shortMax);
            if (visible) {
                total += cosine / max(lightDistance * lightDistance, radius * radius);
            }
        }
    }
    return total * (reciprocalPi / 8.0);
}

vec3 patchAt(int surface, ivec2 cell) {
    int index = (surface * patchGrid + cell.y) * patchGrid + cell.x;
    return irradiance[index].rgb;
}

vec3 indirectRadiance(int surface, vec2 uv) {
    vec2 position = clamp(uv * float(patchGrid) - 0.5, vec2(0.0), vec2(float(patchGrid - 1)));
    ivec2 low = ivec2(floor(position));
    ivec2 high = min(low + 1, ivec2(patchGrid - 1));
    vec2 fraction = fract(position);
    vec3 row0 = mix(patchAt(surface, low), patchAt(surface, ivec2(high.x, low.y)), fraction.x);
    vec3 row1 = mix(patchAt(surface, ivec2(low.x, high.y)), patchAt(surface, high), fraction.x);
    return max(mix(row0, row1, fraction.y), vec3(0.0));
}

vec3 displayColor(vec3 hdr) {
    // Apply exposure and a highlight shoulder before the sRGB transfer.
    vec3 linear = max(hdr * display.frame.z, vec3(0.0));
    linear = linear / (1.0 + linear);
    return mix(1.055 * pow(linear, vec3(1.0 / 2.4)) - 0.055, linear * 12.92,
        lessThanEqual(linear, vec3(0.0031308)));
}

void main() {
    vec2 dimensions = display.frame.xy;
    float side = min(dimensions.x, dimensions.y);
    vec2 uv = (gl_FragCoord.xy * 2.0 - dimensions) / side;
    if (any(greaterThan(abs(uv), vec2(1.0)))) {
        outColor = vec4(0.032, 0.045, 0.068, 1.0);
        return;
    }
    vec3 direction = normalize(vec3(uv.x * cameraTanHalfFov, -uv.y * cameraTanHalfFov, -1.0));
    Hit hit = traceScene(cameraOrigin, direction);
    int mode = int(display.frame.w + 0.5);
    vec3 lightEnergy = display.energy.rgb * display.energy.w;

    float lampDistance = visibleSphere(cameraOrigin, direction, display.light.xyz, display.light.w);
    if (lampDistance < hit.distance && mode != 2) {
        vec3 lampNormal = normalize(cameraOrigin + direction * lampDistance - display.light.xyz);
        float facing = max(dot(lampNormal, -direction), 0.0);
        outColor = vec4(displayColor(lightEnergy * (1.6 + facing * 2.4)), 1.0);
        return;
    }
    if (hit.surface < 0) {
        outColor = vec4(0.032, 0.045, 0.068, 1.0);
        return;
    }
    vec3 lighting = vec3(0.0);
    if (mode != 2) {
        vec3 point = cameraOrigin + direction * hit.distance;
        lighting += surfaceAlbedo(hit.surface) * directIrradiance(point, hit.normal);
    }
    if (mode != 1) {
        lighting += indirectRadiance(hit.surface, hit.uv);
    }
    outColor = vec4(displayColor(lighting * lightEnergy), 1.0);
}
`;
