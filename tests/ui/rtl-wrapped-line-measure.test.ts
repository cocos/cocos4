import { offAndOn } from './rtl-feature-switch';
import { UITransform } from '../../cocos/2d';
import { Label } from '../../cocos/2d/components';
import { RichText } from '../../cocos/2d/components/rich-text';
import { director } from '../../cocos/game/director';
import { Node, Scene } from '../../exports/base';
import { installCharLayoutEnv } from './char-layout-harness';

beforeAll(installCharLayoutEnv);

test('a line packed word by word is measured again after it starts a new line', () => {
    const get = HTMLCanvasElement.prototype.getContext as jest.Mock;
    const implementation = get.getMockImplementation();
    try {
        get.mockImplementation(function (this: HTMLCanvasElement, ...args: unknown[]) {
            const context = implementation!.apply(this, args);
            context.measureText = (text: string) => {
                let width: number;
                switch (text) {
                case 'م':
                    width = 13.515625;
                    break;
                case 'f’ W.':
                    width = context.direction === 'rtl' ? 80.703125 : 78.49609375;
                    break;
                case 'f’':
                    width = 22.5;
                    break;
                case ' ':
                    width = 11.1;
                    break;
                case 'W.':
                    width = 45;
                    break;
                case '1':
                    width = 13.34765625;
                    break;
                default:
                    width = [...text].length * 10;
                    break;
                }
                return { width };
            };
            return context;
        });
        const outcomes = offAndOn(() => {
            const scene = new Scene('test');
            director.runSceneImmediate(scene);
            const node = new Node('text');
            scene.addChild(node);
            node.addComponent(UITransform);
            const rich = node.addComponent(RichText) as any;
            rich.cacheMode = Label.CacheMode.NONE;
            rich.fontSize = 40;
            rich.maxWidth = 94;
            rich.fontFamily = 'Arial Star';
            rich.string = '';
            rich.string = 'م<color=#ff0000>f’ W.</color><size=24>1</size>';
            return [rich._lineCount, rich._linesWidth.slice()];
        });
        expect(outcomes[1]).toEqual([2, [13.515625, 91.84375]]);
    } finally {
        get.mockImplementation(implementation);
    }
});
