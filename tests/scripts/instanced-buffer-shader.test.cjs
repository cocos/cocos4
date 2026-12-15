// Run with node --test tests/scripts/instanced-buffer-shader.test.cjs.
// Exercise the real batching implementation with a minimal GPU device substitute.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.resolve(__dirname, '../../cocos/rendering/instanced-buffer.ts');
const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
class BufferInfo {
    constructor(usage, memory, size, stride) { Object.assign(this, { size, stride }); }
}
const exportsObject = {};
vm.runInNewContext(source, {
    exports: exportsObject,
    require(id) {
        if (id === './define') return {
            ENABLE_PROBE_BLEND: false,
            getPassPool: () => ({ add: () => ({}), reset() {} }),
        };
        if (id === '../gfx') return {
            BufferUsageBit: {}, MemoryUsageBit: {}, BufferInfo,
            InputAssemblerInfo: class {}, Attribute: class {},
        };
        throw new Error(`Unexpected runtime dependency: ${id}`);
    },
}, { filename });

function fixture() {
    const device = {
        createBuffer: ({ size }) => ({ size, resize(size) { this.size = size; }, destroy() {} }),
        createInputAssembler: () => ({ destroy() {} }),
    };
    const buffer = new exportsObject.InstancedBuffer({ device });
    const texture = { objectID: 1 };
    const model = (shader, value = 1) => ({
        instancedAttributeBlock: { buffer: new Uint8Array([value]), attributes: [] },
        inputAssembler: { indexBuffer: { objectID: 1 }, vertexBuffers: [], attributes: [] },
        descriptorSet: { getTexture: () => texture },
        useReflectionProbeType: 0, shaders: [shader], passes: [{ priority: 0 }], priority: 0,
    });
    return { buffer, model };
}

test('different shader variants cannot overwrite an occupied batch', () => {
    const { buffer, model } = fixture();
    const a = { typedID: 1 }, b = { typedID: 2 };
    buffer.merge(model(a, 11), 0);
    buffer.merge(model(b, 22), 0);
    buffer.merge(model(a, 33), 0);
    assert.equal(buffer.instances.length, 2);
    assert.equal(buffer.instances[0].shader, a);
    assert.equal(buffer.instances[0].count, 2);
    assert.deepEqual(Array.from(buffer.instances[0].data.slice(0, 2)), [11, 33]);
    assert.equal(buffer.instances[1].shader, b);
    assert.equal(buffer.instances[1].count, 1);
});

test('identical shaders still merge into one draw batch', () => {
    const { buffer, model } = fixture();
    const shader = { typedID: 1 };
    buffer.merge(model(shader), 0);
    buffer.merge(model(shader), 0);
    assert.equal(buffer.instances.length, 1);
    assert.equal(buffer.instances[0].count, 2);
});

test('shaderImplant determines shader compatibility', () => {
    const { buffer, model } = fixture();
    const a = { typedID: 1 }, b = { typedID: 2 };
    buffer.merge(model(a), 0);
    buffer.merge(model(a), 0, b);
    buffer.merge(model(b), 0, a);
    assert.equal(buffer.instances.length, 2);
    assert.equal(buffer.instances[0].shader, a);
    assert.equal(buffer.instances[0].count, 2);
    assert.equal(buffer.instances[1].shader, b);
});

test('clearing and reversing shader order keeps batches separate', () => {
    const { buffer, model } = fixture();
    const a = { typedID: 1 }, b = { typedID: 2 };
    buffer.merge(model(a), 0);
    buffer.merge(model(b), 0);
    buffer.clear();
    buffer.merge(model(b), 0);
    buffer.merge(model(a), 0);
    assert.equal(buffer.instances.length, 2);
    for (const instance of buffer.instances) assert.equal(instance.count, 1);
    assert.equal(new Set(buffer.instances.map((instance) => instance.shader)).size, 2);
});
