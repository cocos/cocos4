import { Node } from '../../cocos/scene-graph/node';
import { NodeEventType } from '../../cocos/scene-graph/node-event';
import { DispatcherEventType, NodeEventProcessor } from '../../cocos/scene-graph/node-event-processor';
import { Scene } from '../../cocos/scene-graph/scene';
import { deserialize, instantiate } from '../../cocos/serialization';

describe('Node visibility', () => {
    test('visibleInHierarchy follows the hierarchy without touching visible', () => {
        const parent = new Node('parent');
        const child = new Node('child');
        const grandChild = new Node('grandChild');
        parent.addChild(child);
        child.addChild(grandChild);

        expect(parent.visible).toBe(true);
        expect(parent.visibleInHierarchy).toBe(true);
        expect(child.visibleInHierarchy).toBe(true);
        expect(grandChild.visibleInHierarchy).toBe(true);

        parent.visible = false;
        expect(parent.visible).toBe(false);
        expect(parent.visibleInHierarchy).toBe(false);
        expect(child.visible).toBe(true);
        expect(child.visibleInHierarchy).toBe(false);
        expect(grandChild.visible).toBe(true);
        expect(grandChild.visibleInHierarchy).toBe(false);

        child.visible = false;
        parent.visible = true;
        expect(parent.visibleInHierarchy).toBe(true);
        expect(child.visible).toBe(false);
        expect(child.visibleInHierarchy).toBe(false);
        expect(grandChild.visibleInHierarchy).toBe(false);
    });

    test('attaching and reparenting keeps visibility state in sync', () => {
        const hiddenParent = new Node('hiddenParent');
        hiddenParent.visible = false;
        const visibleParent = new Node('visibleParent');
        const child = new Node('child');
        const grandChild = new Node('grandChild');
        child.addChild(grandChild);

        hiddenParent.addChild(child);
        expect(child.visibleInHierarchy).toBe(false);
        expect(grandChild.visibleInHierarchy).toBe(false);

        visibleParent.addChild(child);
        expect(child.visibleInHierarchy).toBe(true);
        expect(grandChild.visibleInHierarchy).toBe(true);

        hiddenParent.addChild(child);
        expect(child.visibleInHierarchy).toBe(false);
        expect(grandChild.visibleInHierarchy).toBe(false);
    });

    test('changing visibility does not trigger active state or component lifecycle', () => {
        const node = new Node('node');
        const activeChanged: boolean[] = [];
        node.on(NodeEventType.ACTIVE_CHANGED, (_event: unknown, active: boolean) => {
            activeChanged.push(active);
        });

        node.visible = false;
        node.visible = true;
        expect(activeChanged).toEqual([]);
        expect(node.active).toBe(true);
        expect(node.activeInHierarchy).toBe(false);
    });

    test('deserialized hierarchy computes visibility', () => {
        const archive = [{
            __type__: 'cc.Scene',
            _visible: false,
            _children: [{ __id__: 1 }, { __id__: 2 }],
        }, {
            __type__: 'cc.Node',
            _name: 'ChildOfHiddenScene',
            _parent: { __id__: 0 },
            _children: [],
        }, {
            __type__: 'cc.Node',
            _name: 'SelfHidden',
            _visible: false,
            _parent: { __id__: 0 },
            _children: [],
        }];
        const scene = deserialize(archive) as Scene;
        scene._onBatchCreated(false);

        expect(scene.visible).toBe(false);
        expect(scene.visibleInHierarchy).toBe(false);
        const childOfHiddenScene = scene.getChildByPath('ChildOfHiddenScene')!;
        expect(childOfHiddenScene.visible).toBe(true);
        expect(childOfHiddenScene.visibleInHierarchy).toBe(false);
        const selfHidden = scene.getChildByPath('SelfHidden')!;
        expect(selfHidden.visible).toBe(false);
        expect(selfHidden.visibleInHierarchy).toBe(false);
    });

    test('instantiated nodes compute visibility', () => {
        const parent = new Node('parent');
        parent.visible = false;
        const child = new Node('child');
        parent.addChild(child);

        const clone = instantiate(parent) as Node;
        expect(clone.visible).toBe(false);
        expect(clone.visibleInHierarchy).toBe(false);
        expect(clone.children.length).toBe(1);
        expect(clone.children[0].visible).toBe(true);
        expect(clone.children[0].visibleInHierarchy).toBe(false);
    });

    test('visibility does not modify opacity state', () => {
        const node = new Node('node');
        node._uiProps.localOpacity = 0.5;
        node._uiProps.colorDirty = false;

        node.visible = false;
        node.visible = true;
        expect(node._uiProps.localOpacity).toBe(0.5);
        expect(node._uiProps.colorDirty).toBe(false);

        node.visible = false;
        node._uiProps.localOpacity = 0.75;
        node.visible = true;
        expect(node._uiProps.localOpacity).toBe(0.75);
    });

    test('hierarchy callbacks see updated visibility when reparenting', () => {
        const parent = new Node();
        const child = new Node();
        const leaf = new Node();
        child.addChild(leaf);
        parent.visible = false;
        const states: boolean[] = [];
        child.on(NodeEventType.PARENT_CHANGED, () => states.push(child.visibleInHierarchy));
        parent.on(NodeEventType.CHILD_ADDED, () => states.push(leaf.visibleInHierarchy));
        parent.addChild(child);
        child.removeFromParent();
        expect(states).toEqual([false, false, true]);
    });

    test('only the changed branch recomputes, once on the next read', () => {
        const root = new Node();
        const branch = new Node();
        const sibling = new Node();
        const leaf = new Node();
        root.addChild(branch);
        root.addChild(sibling);
        branch.addChild(leaf);
        expect(leaf.visibleInHierarchy).toBe(true);
        expect(sibling.visibleInHierarchy).toBe(true);

        const updateLeaf = jest.spyOn(leaf as any, '_updateVisibility');
        const updateSibling = jest.spyOn(sibling as any, '_updateVisibility');
        try {
            branch.visible = false;
            branch.visible = true;
            branch.visible = false;
            expect(updateLeaf).not.toHaveBeenCalled();
            expect(leaf.visibleInHierarchy).toBe(false);
            expect(leaf.visibleInHierarchy).toBe(false);
            expect(updateLeaf).toHaveBeenCalledTimes(1);
            expect(sibling.visibleInHierarchy).toBe(true);
            expect(updateSibling).not.toHaveBeenCalled();
        } finally {
            updateLeaf.mockRestore();
            updateSibling.mockRestore();
        }
    });

    test('attaching leaves top-down keeps ancestor caches valid', () => {
        const root = new Node();
        const spy = jest.spyOn(root as any, '_updateVisibility');
        let parent = root;
        for (let i = 0; i < 100; ++i) {
            const child = new Node();
            parent.addChild(child);
            parent = child;
        }
        expect(parent.visibleInHierarchy).toBe(true);
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
    });

    test('bottom-up reparenting does not eagerly walk descendant visibility', () => {
        const hiddenRoot = new Node('hiddenRoot');
        hiddenRoot.visible = false;
        const leaf = new Node('leaf');
        const firstParent = new Node('parent0');
        firstParent.addChild(leaf);
        const leafUpdate = jest.spyOn(leaf as any, '_updateVisibility');
        let current: Node = firstParent;
        for (let i = 1; i < 50; ++i) {
            const parent = new Node(`parent${i}`);
            parent.addChild(current);
            hiddenRoot.addChild(parent);
            current = parent;
        }
        expect(leafUpdate).not.toHaveBeenCalled();

        expect(leaf.visibleInHierarchy).toBe(false);
        hiddenRoot.visible = true;
        expect(leaf.visibleInHierarchy).toBe(true);
        leafUpdate.mockRestore();
    });

    test('SUBTREE_HIDDEN event reports the hidden subtree root', () => {
        const hiddenRoots: Node[] = [];
        const listener = (node: Node): void => {
            hiddenRoots.push(node);
        };
        NodeEventProcessor.callbacksInvoker.on(DispatcherEventType.SUBTREE_HIDDEN, listener);
        try {
            const parent = new Node('parent');
            const child = new Node('child');
            parent.addChild(child);
            parent.visible = false;
            expect(hiddenRoots).toEqual([parent]);

            parent.visible = true;
            child.visible = false;
            expect(hiddenRoots).toEqual([parent, child]);

            child.visible = true;
            const hiddenParent = new Node('hiddenParent');
            hiddenParent.visible = false;
            expect(hiddenRoots).toEqual([parent, child, hiddenParent]);
            hiddenParent.addChild(child);
            expect(hiddenRoots).toEqual([parent, child, hiddenParent, child]);
        } finally {
            NodeEventProcessor.callbacksInvoker.off(DispatcherEventType.SUBTREE_HIDDEN, listener);
        }
    });

    test('visibility changed in PARENT_CHANGED callback is reconciled after mounting', () => {
        const parent = new Node('parent');
        const child = new Node('child');
        const leaf = new Node();
        child.addChild(leaf);
        child.on(NodeEventType.PARENT_CHANGED, () => {
            expect(leaf.visibleInHierarchy).toBe(true);
            parent.visible = false;
            expect(leaf.visibleInHierarchy).toBe(false);
        });
        parent.addChild(child);
        expect(parent.visibleInHierarchy).toBe(false);
        expect(child.visibleInHierarchy).toBe(false);

        const hiddenParent = new Node('hiddenParent');
        hiddenParent.visible = false;
        const otherChild = new Node('otherChild');
        otherChild.on(NodeEventType.PARENT_CHANGED, () => {
            hiddenParent.visible = true;
        });
        hiddenParent.addChild(otherChild);
        expect(hiddenParent.visibleInHierarchy).toBe(true);
        expect(otherChild.visibleInHierarchy).toBe(true);
    });
});
