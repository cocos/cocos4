// Run with: node scripts/test-native-ui-batches.cjs <path-to-windows-game.exe>
// Use an unencrypted Windows build with 2D and UI enabled and a static launch scene.
// Only the temporary copy runs the test. The original application and engine are untouched.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Each string is one screen canvas. Its digits select sprite textures.
const layouts = [
    ['0000'], ['0011'], ['00', '00'], ['00', '11'],
    ['00', ''], ['00', '', '11'], ['0', '1', '0', '1'],
];

async function measure (cc, cases) {
    const { Camera, Canvas, Director, Layers, Node, Sprite, SpriteFrame, Texture2D, UITransform, director } = cc;
    async function settle () {
        for (let i = 0; i < 5; ++i) {
            await new Promise((resolve) => director.once(Director.EVENT_END_FRAME, resolve));
        }
        const device = director.root.device;
        return [device.numDrawCalls, device.numTris];
    }

    // The launch scene can still be loading when the first frames finish.
    while (!director.getScene()) {
        await new Promise((resolve) => director.once(Director.EVENT_END_FRAME, resolve));
    }
    await settle();
    const scene = director.getScene();
    for (const child of scene.children) child.active = false;
    const eye = new Node('UI camera');
    scene.addChild(eye);
    eye.setPosition(0, 0, 100);
    const camera = eye.addComponent(Camera);
    camera.projection = Camera.ProjectionType.ORTHO;
    camera.orthoHeight = 100;
    camera.visibility = Layers.Enum.UI_2D;
    camera.clearFlags = Camera.ClearFlag.SOLID_COLOR;
    const [baseDraws, baseTris] = await settle();

    const frames = [0, 1].map(() => {
        const texture = new Texture2D();
        texture.reset({ width: 4, height: 4, format: Texture2D.PixelFormat.RGBA8888 });
        texture.uploadData(new Uint8Array(64).fill(255));
        const frame = new SpriteFrame();
        frame.texture = texture;
        frame.packable = false;
        return frame;
    });

    const results = [];
    for (const layout of cases) {
        const roots = layout.map((textures, i) => {
            const root = new Node('Canvas');
            root.layer = Layers.Enum.UI_2D;
            root.active = false;
            scene.addChild(root);
            root.addComponent(UITransform).setContentSize(100, 100);
            root.addComponent(Canvas).alignCanvasWithScreen = false;
            for (const digit of textures) {
                const child = new Node('Sprite');
                child.layer = root.layer;
                root.addChild(child);
                child.setPosition(root.children.length * 8, i * 8, 0);
                child.addComponent(UITransform).setContentSize(4, 4);
                child.addComponent(Sprite).spriteFrame = frames[Number(digit)];
            }
            root.active = true;
            return root;
        });
        const [draws, tris] = await settle();
        results.push({ layout, draws: draws - baseDraws, triangles: tris - baseTris });
        for (const root of roots) root.destroy();
        await settle();
    }
    return results;
}

function run (exe) {
    const source = path.dirname(exe);
    const entry = path.join('Resources', 'application.js');
    const original = fs.readFileSync(path.join(source, entry), 'utf8');
    const hook = 'onPostSystemInit() {';
    assert.ok(original.includes(hook), 'Expected Creator application.js with onPostSystemInit');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-ui-batch-'));
    try {
        const app = path.join(temp, 'game');
        const output = path.join(temp, 'batches.json');
        fs.cpSync(source, app, {
            recursive: true,
            filter: (file) => file !== path.join(source, entry),
        });
        const test = `
            cc.game.onPostProjectInitDelegate.add(() => {
                const finish = (result) => {
                    cc.native.fileUtils.writeStringToFile(JSON.stringify(result), ${JSON.stringify(output.replaceAll('\\', '/'))});
                    cc.game.end();
                };
                (${measure.toString()})(cc, ${JSON.stringify(layouts)}).then(finish, (err) => finish({ error: String(err.stack || err) }));
            });`;
        fs.writeFileSync(path.join(app, entry), original.replace(hook, () => hook + test));
        const child = spawnSync(path.join(app, path.basename(exe)), [], { cwd: app, timeout: 60000, windowsHide: true });
        if (child.error) throw child.error;
        assert.equal(child.status, 0, child.stderr.toString());
        const rows = JSON.parse(fs.readFileSync(output, 'utf8'));
        console.log(JSON.stringify(rows));
        assert.ok(Array.isArray(rows), rows.error);
        assert.deepEqual(rows.map(({ layout }) => layout), layouts);
        for (const { layout, draws, triangles } of rows) {
            const batches = layout.reduce((sum, s) => sum + (s.match(/0+|1+/g) || []).length, 0);
            assert.equal(triangles, 2 * layout.join('').length, JSON.stringify(layout));
            assert.equal(draws, batches, JSON.stringify(layout));
        }
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}

assert.ok(process.argv[2] && fs.statSync(process.argv[2]).isFile(), 'Pass the path to a built Windows game executable');
run(path.resolve(process.argv[2]));
