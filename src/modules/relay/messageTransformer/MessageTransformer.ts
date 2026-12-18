import type { FidelityRef } from '../fidelity/hooks';
import { emojiToString, GeneralEmoji, replaceEmojis } from './emojis';

export default abstract class MessageTransformer<SourceMessage, TargetMessage> {
    constructor(protected readonly fidelityRef: Readonly<FidelityRef>) {}

    abstract transformMessage(
        message: SourceMessage,
        otherEmojis?: GeneralEmoji[]
    ): Promise<TargetMessage>;

    protected replaceEmojis(content: string, emojis: GeneralEmoji[]): string {
        return replaceEmojis(content, (emoji) => {
            const matchingEmoji = emojis.find((e) => e.name === emoji.name);
            if (matchingEmoji) {
                return `<${matchingEmoji.animated ? 'a' : ''}:${matchingEmoji.name}:${matchingEmoji.id}>`;
            }
            return emojiToString(emoji);
        });
    }
}
