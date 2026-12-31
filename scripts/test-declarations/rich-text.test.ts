import { RichText } from 'cc';

// Existing subclasses can call the protected refresh hook in all build profiles.
export class RichTextDeclarationTest extends RichText {
    refresh (): void {
        this._updateRichTextStatus();
    }
}
