const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('native GLSL4 binding scan skips only absent Web probe blocks and reaches later bindings', (t) => {
    const compiler = process.env.CXX || 'c++';
    if (!process.env.CXX && spawnSync(compiler, ['--version']).error?.code === 'ENOENT') {
        return t.skip('Requires a C++17 compiler');
    }
    const root = path.resolve(__dirname, '../..');
    const file = 'native/cocos/renderer/pipeline/custom/NativeProgramLibrary.cpp';
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    // Both functions are private to the translation unit. Compile the actual scanner
    // with a minimal descriptor list and turn contract failures into testable errors.
    const begin = source.indexOf('std::pair<uint32_t, uint32_t> findBinding(');
    const end = source.indexOf('void overwriteShaderProgramBinding(', begin);
    assert.ok(begin >= 0 && end > begin);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-native-probe-binding-'));
    const output = path.join(dir, process.platform === 'win32' ? 'test.exe' : 'test');
    t.after(() => {
        fs.rmSync(output, { force: true });
        fs.rmdirSync(dir);
    });
    const harness = String.raw`
#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <memory_resource>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
namespace ccstd = std;
namespace boost::container { namespace pmr = std::pmr; }
namespace gfx {
struct Binding { std::string name; uint32_t set; uint32_t binding; };
struct ShaderInfo {
    std::vector<Binding> blocks, buffers, samplerTextures, samplers, textures, images, subpassInputs;
};
}
#define CC_EXPECTS(expr) do { if (!(expr)) throw std::logic_error(#expr); } while (false)
#define CC_ENSURES(expr) CC_EXPECTS(expr)
${source.slice(begin, end)}

int main() try {
    gfx::ShaderInfo info;
    info.blocks.push_back({"CCSH", 2, 6});
    info.samplerTextures.push_back({"testTexture", 1, 2});
    const auto rewrite = [&](std::string code) {
        overwriteShaderSourceBinding(info, code, std::pmr::get_default_resource());
        return code;
    };
    const std::string optional =
        "#if CC_USE_NEURAL_POINT_SHADOW\nlayout(set = 2, binding = 17) uniform CCNeuralPointShadow { vec4 light; };\n#endif\n"
        "#if CC_USE_NEURAL_SURFACE_SH\nlayout(set = 2, binding = 16) uniform CCNeuralSurfaceSH { vec4 sh; };\n#endif\n"
        "#if CC_USE_SHARED_NEURAL_SURFACE_SH\nlayout(set = 2, binding = 18) uniform CCNeuralVolumeSH { vec4 grid; };\n#endif\n";
    const auto code = rewrite(optional + "layout(binding = 0) uniform CCSH { vec4 v; };\n"
                                         "layout(binding = 0) uniform sampler2D testTexture;");
    CC_EXPECTS(code == optional + "layout(set = 2, binding = 6) uniform CCSH { vec4 v; };\n"
                                  "layout(set = 1, binding = 2) uniform sampler2D testTexture;");
    for (const char *missing : {"layout(binding = 0) uniform CCNeuralPointShadowExtra { vec4 x; };",
                                "layout(binding = 0) uniform sampler2D CCNeuralPointShadow;",
                                "layout(binding = 0) buffer CCNeuralSurfaceSH { vec4 y; };"}) {
        try {
            rewrite(missing);
            return 1;
        } catch (const std::logic_error &error) {
            CC_EXPECTS(std::string_view(error.what()) == "false");
        }
    }
    info.blocks.push_back({"CCNeuralPointShadow", 1, 3});
    CC_EXPECTS(rewrite("layout(binding = 0) uniform CCNeuralPointShadow { vec4 v; };") ==
               "layout(set = 1, binding = 3) uniform CCNeuralPointShadow { vec4 v; };");
    return 0;
} catch (const std::exception &error) {
    std::fprintf(stderr, "Unexpected binding error: %s\n", error.what());
    return 2;
}
`;
    execFileSync(compiler, ['-std=c++17', '-x', 'c++', '-', '-o', output], { input: harness, cwd: dir });
    execFileSync(output, [], { cwd: dir, timeout: 5000 });
});
