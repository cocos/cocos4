import { director } from '../../cocos/game/director';
import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { Stage } from '../../cocos/2d/renderer/stencil-manager';

function createRenderableNode (): any {
    return {
        activeInHierarchy: true,
        visible: true,
        visibleInHierarchy: true,
        children: [],
        _static: false,
        _uiProps: {
            uiComp: {
                priority: 0,
                color: { a: 255 },
                stencilStage: Stage.DISABLED,
                enabledInHierarchy: true,
                postUpdateAssembler: jest.fn(),
            },
            localOpacity: 1,
            colorDirty: false,
            setOpacity: jest.fn(),
        },
    };
}

describe('Batcher2D visibility pruning', () => {
    test('walk skips the subtree of an invisible container', () => {
        const batcher = new Batcher2D(director.root!);
        const handleSpy = jest.spyOn(batcher as any, '_handleUIRenderer').mockImplementation(() => {});
        try {
            const leaf = createRenderableNode();
            const container = createRenderableNode();
            container.visible = false;
            container.visibleInHierarchy = false;
            container.children.push(leaf);

            batcher.walk(container);
            expect(handleSpy.mock.calls.length).toBe(0);
            expect(leaf._uiProps.setOpacity).not.toHaveBeenCalled();

            container.visible = true;
            // An independent walk may start below a hidden ancestor.
            batcher.walk(container);
            expect(handleSpy).not.toHaveBeenCalled();
            container.visibleInHierarchy = true;
            batcher.walk(container);
            expect(handleSpy.mock.calls.length).toBe(2);
            expect(handleSpy.mock.calls[0][0]).toBe(container._uiProps.uiComp);
            expect(handleSpy.mock.calls[1][0]).toBe(leaf._uiProps.uiComp);
        } finally {
            handleSpy.mockRestore();
            batcher.destroy();
        }
    });
});
