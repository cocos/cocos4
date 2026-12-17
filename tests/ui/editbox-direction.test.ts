import { offAndOn } from "./rtl-feature-switch";
import { HorizontalTextAlignment, TextDirection } from "../../cocos/2d/components";
import { EditBoxImpl } from "../../cocos/ui/editbox/edit-box-impl";

test('the web input element follows the direction of the text label', () => {
    const impl = new EditBoxImpl();
    impl._edTxt = document.createElement('input');

    const textLabel = {
        fontFamily: 'Arial',
        fontColor: null,
        fontSize: 20,
        horizontalAlign: HorizontalTextAlignment.LEFT,
        direction: TextDirection.AUTO,
        color: { toCSS: (): string => '#000000' },
        node: { scale: { y: 1 } },
    };

    const dir = (): string => {
        (impl as any)._updateTextLabel(textLabel);
        return impl._edTxt!.dir;
    };

    // 'auto' lets the browser decide from the text that is being typed
    expect(offAndOn(dir)).toEqual(['', 'auto']);

    textLabel.direction = TextDirection.RTL;
    expect(dir()).toBe('rtl');

    textLabel.direction = TextDirection.LTR;
    expect(dir()).toBe('ltr');
});
