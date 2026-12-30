set(BOX2D_V3_ROOT "${EXTERNAL_ROOT}/sources/box2d-v3")
if(NOT EXISTS "${BOX2D_V3_ROOT}/src/physics_world.c" OR
   NOT EXISTS "${BOX2D_V3_ROOT}/src/joint.c" OR
   NOT EXISTS "${EXTERNAL_ROOT}/emscripten/box2d-v3/native/bridge.c")
    message(FATAL_ERROR "Box2D v3 sources or bridge missing. Refresh cocos-engine-external from native/external-config.json.")
endif()

# The first two snapshots published as v4.0.0-11 both missed overflow joint events.
# Reject only their known stale source, so newer external revisions need no allowlist.
file(READ "${BOX2D_V3_ROOT}/src/joint.c" BOX2D_V3_JOINT_SOURCE)
string(SHA256 BOX2D_V3_JOINT_HASH "${BOX2D_V3_JOINT_SOURCE}")
if(BOX2D_V3_JOINT_HASH STREQUAL "a91d23906ec3771b6d399f64fceb17f08b400b3fb2713d2ff46667f9c8f0d54e")
    message(FATAL_ERROR "Outdated Box2D v3 sources. Refresh cocos-engine-external from native/external-config.json (v4.0.0-11 at 32d2eb6a or later).")
endif()

# Keep C17, Box2D headers and the native export annotation local to this library.
file(GLOB BOX2D_V3_SOURCES "${BOX2D_V3_ROOT}/src/*.c")
add_library(cc_box2d_v3 STATIC ${BOX2D_V3_SOURCES} native-bridge.c bridge.h)
target_include_directories(cc_box2d_v3 BEFORE PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}"
    "${BOX2D_V3_ROOT}/include"
    "${EXTERNAL_ROOT}"
)
set_target_properties(cc_box2d_v3 PROPERTIES
    POSITION_INDEPENDENT_CODE ON
    C_VISIBILITY_PRESET hidden
    UNITY_BUILD OFF
)

if(CMAKE_VERSION VERSION_LESS 3.21)
    # Older Android and Windows generators do not recognize C_STANDARD 17.
    set_property(TARGET cc_box2d_v3 PROPERTY C_STANDARD)
    if(MSVC)
        target_compile_options(cc_box2d_v3 PRIVATE /std:c17)
    else()
        target_compile_options(cc_box2d_v3 PRIVATE -std=gnu17)
    endif()
else()
    set_target_properties(cc_box2d_v3 PROPERTIES C_STANDARD 17 C_STANDARD_REQUIRED ON)
endif()

if(APPLE)
    # The Mac template still targets 10.14, one release before aligned_alloc.
    set_source_files_properties("${BOX2D_V3_ROOT}/src/core.c" PROPERTIES
        COMPILE_OPTIONS "-include;${CMAKE_CURRENT_SOURCE_DIR}/apple-aligned-alloc.h")
endif()

if(MSVC)
    # Only the wide solver uses AVX2. Box2D selects it at runtime.
    if(CMAKE_C_COMPILER_ID STREQUAL "MSVC" AND CMAKE_C_COMPILER_ARCHITECTURE_ID MATCHES "^(x64|X86)$")
        set_source_files_properties("${BOX2D_V3_ROOT}/src/contact_solver_w8.c" PROPERTIES COMPILE_OPTIONS /arch:AVX2)
    endif()
else()
    target_compile_options(cc_box2d_v3 PRIVATE -ffp-contract=off)
endif()
