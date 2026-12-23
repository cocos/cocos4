import { Canvas, SpriteFrame, UITransform } from '../../cocos/2d';
import { Sprite, UIOpacity } from '../../cocos/2d/components';
import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { Texture2D } from '../../cocos/asset/assets';
import { Camera, Node, Scene, Size, director, game } from '../../exports/base';

describe('Sprite visibility and cascaded opacity', () => {
    let batcher: Batcher2D;
    let spriteNode: Node;
    let sprite: Sprite;
    let groupOpacity: UIOpacity;

    beforeAll(() => {
        const root = director.root as unknown as { _batcher: Batcher2D | null };
        batcher = new Batcher2D(director.root!);
        root._batcher = batcher;
        batcher.initialize();
    });

    afterAll(() => batcher.destroy());

    beforeEach(() => {
        const scene = new Scene('Sprite visibility opacity');
        director.runSceneImmediate(scene);
        const canvasNode = new Node('Canvas');
        scene.addChild(canvasNode);
        const canvas = canvasNode.addComponent(Canvas)!;
        const uiTrans = canvasNode.addComponent(UITransform)!;
        uiTrans.contentSize = new Size(600, 600);
        const cameraNode = new Node('UICamera');
        const camera = cameraNode.addComponent(Camera)!;
        cameraNode.parent = canvasNode;
        canvas.cameraComponent = camera;

        const group = new Node('group');
        canvasNode.addChild(group);
        groupOpacity = group.addComponent(UIOpacity)!;

        spriteNode = new Node('sprite');
        group.addChild(spriteNode);
        sprite = spriteNode.addComponent(Sprite)!;
        const spriteFrame = new SpriteFrame();
        spriteFrame.texture = new Texture2D();
        sprite.spriteFrame = spriteFrame;
        sprite.type = Sprite.Type.SIMPLE;
    });

    afterEach(() => {
        director.runSceneImmediate(new Scene('Cleanup'));
    });

    test.each(['self', 'parent'])('refreshes vertices after moving a hidden %s and reading its world matrix', (target) => {
        const hidden = target === 'self' ? spriteNode : spriteNode.parent!;
        game.step();
        const x = sprite.renderData!.chunk.vb[0];
        hidden.visible = false;
        hidden.setPosition(125, 0, 0);
        expect(spriteNode.worldMatrix.m12).toBeCloseTo(125);
        game.step();
        hidden.visible = true;
        game.step();
        expect(sprite.renderData!.chunk.vb[0]).toBeCloseTo(x + 125);
    });

    test('parent opacity change while the sprite node is hidden is applied when shown again', () => {
        game.step();
        spriteNode.visible = false;
        game.step();
        groupOpacity.opacity = 128;
        game.step();
        spriteNode.visible = true;
        game.step();

        expect(sprite.renderData!.chunk.vb[8]).toBeCloseTo(128 / 255, 3);
    });
});
