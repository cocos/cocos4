cmake_minimum_required(VERSION 3.22)
project(cocos_box2d LANGUAGES C CXX)

if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "Configure with emcmake cmake")
endif()

include(FetchContent)
if(POLICY CMP0135)
    cmake_policy(SET CMP0135 NEW)
endif()

# Box2D v3.2.0
FetchContent_Declare(box2d
    URL https://codeload.github.com/erincatto/box2d/tar.gz/178495ba35695aefe9c321e569d2277f06db3b90
    URL_HASH SHA256=f226d0684c46d06ddbc947c2ab33758cb220eca6624549778250e94f845097c9
)
FetchContent_MakeAvailable(box2d)

add_executable(box2d3 bindings.cpp)
target_link_libraries(box2d3 PRIVATE box2d)
target_compile_features(box2d3 PRIVATE cxx_std_17)
set_target_properties(box2d3 PROPERTIES SUFFIX ".wasm")

foreach(target box2d box2d3)
    target_compile_options(${target} PRIVATE -Oz -flto -ffp-contract=off)
endforeach()

target_link_options(box2d3 PRIVATE
    -Oz -flto --no-entry -sALLOW_MEMORY_GROWTH=1 -sFILESYSTEM=0 -sMALLOC=emmalloc
    -Wl,--wrap=clock_gettime,--wrap=b2Log -sSUPPORT_LONGJMP=0
    -sBINARYEN_EXTRA_PASSES=--converge
)

# Mini-game hosts may only support the original WebAssembly instruction set.
# Emscripten's libc can still introduce post-MVP instructions without SIMD.
if(BOX2D_DISABLE_SIMD)
    find_program(WASM_OPT wasm-opt HINTS "$ENV{EMSDK}/upstream/bin" REQUIRED)
    find_program(WASM2JS wasm2js HINTS "$ENV{EMSDK}/upstream/bin" REQUIRED)
    find_program(NODE node REQUIRED NO_CMAKE_FIND_ROOT_PATH)
    set_property(TARGET box2d3 APPEND PROPERTY LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/build-js.cjs")
    add_custom_command(TARGET box2d3 POST_BUILD
        COMMAND "${WASM_OPT}" "$<TARGET_FILE:box2d3>"
            --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext
            --signext-lowering --llvm-nontrapping-fptoint-lowering --llvm-memory-copy-fill-lowering
            --strip-target-features -o portable.wasm
        COMMAND "${WASM_OPT}" portable.wasm --mvp-features -Oz --converge -o box2d3-mvp.wasm
        # Use the same scalar solver on hosts without WebAssembly.
        COMMAND "${WASM2JS}" box2d3-mvp.wasm -Oz --deterministic --emscripten -o portable.js
        COMMAND "${NODE}" "${CMAKE_CURRENT_SOURCE_DIR}/build-js.cjs" portable.js box2d3.asm.js
        BYPRODUCTS portable.wasm box2d3-mvp.wasm portable.js box2d3.asm.js
        VERBATIM
    )
endif()
