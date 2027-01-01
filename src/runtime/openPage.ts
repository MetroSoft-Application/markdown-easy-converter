/**
 * @fileoverview コンテキストが閉じられても必ず完了する、ページの作成。変換（src/main.ts）と図の描画（peleMermaid.ts、plantUml.ts）で使う。
 * 実行境界: Node。
 */
import type { BrowserContext, Page } from 'playwright-core';

/**
 * ページを開く。作成の途中でコンテキストが閉じられたら（中断・時間切れ・ブラウザーの終了）失敗させる。
 * ページの作成中にコンテキストを閉じると、Playwrightの`newPage`が成功も失敗もしないことがある。待ち続けると、
 * 後に並ぶ変換もすべて止まるため、閉じた通知と競わせる。
 * @param context - ページを作るコンテキスト。
 * @returns 開いたページ。
 * @throws コンテキストが閉じられた場合、またはページを作れない場合。
 */
export function openPage(context: BrowserContext): Promise<Page> {
    return new Promise<Page>((resolve, reject) => {
        const onClose = (): void => reject(new Error('The browser context was closed while a page was being opened.'));
        context.once('close', onClose);
        void context.newPage().then(resolve, reject).finally(() => context.off('close', onClose));
    });
}
