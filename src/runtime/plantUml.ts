/**
 * @fileoverview PlantUMLの図を、通信を遮断した隔離ページで描画する。ページは変換の間で使い回し、要求は1つずつ処理する。
 * 実行境界: Node。描画はブラウザーのページ（dist/plantuml-engine.js、ソースは plantUmlEngine.ts）が行う。
 * 副作用: 最初の図でブラウザーのコンテキストを開く。図のない文書では何も読み込まない。closePlantUmlRendererで閉じる。
 */
import { readFile } from 'node:fs/promises';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import type { PlantUmlTheme } from '../shared/plantUmlSource';
import { openPage } from './openPage';
import type { PlantUmlEngineResult } from './plantUmlEngine';

/**
 * 特定のPlantUMLの図を描画できないことを表すエラー。構文エラー、未対応の記法、ソース長・SVGサイズの上限超過、時間切れが該当する。
 * 呼び出し側が図単位のエラー表示へ置き換えて、文書の出力を続けるために区別する。messageにソース本文を含めない。
 */
export class PlantUmlDiagramError extends Error {
    /**
     * @param message - 図を描画できなかった理由。
     * @param options - 元の例外。診断用で、出力へは含めない。
     */
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'PlantUmlDiagramError';
    }
}

/** 図1つに許す描画時間。Mermaidと同じにする。 */
const RENDER_TIMEOUT_MS = 180_000;
/** ソースの文字数の上限。Mermaidと同じにする。 */
const MAX_SOURCE_CHARS = 50_000;
/** SVGの文字数の上限。Mermaidと同じにする。 */
const MAX_SVG_CHARS = 12_000_000;
/**
 * 描画ページの中身。Graphviz（WebAssembly）のために'wasm-unsafe-eval'だけを許し、通信先は1つも許さない。
 * Graphvizは基準URLを必要とするため、実在しない名前（.invalid）を与える。
 */
const PAGE_HTML = '<!doctype html><html><head><meta charset="utf-8"><base href="https://mve-plantuml.invalid/">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\' \'wasm-unsafe-eval\'; '
    + 'img-src data:; style-src \'unsafe-inline\'"></head><body></body></html>';

/** closePlantUmlRendererを呼んだ回数。閉じる前に並んだ図を、閉じた後に描き始めないために使う。 */
let generation = 0;
/** 描画を1つずつ行うための待ち行列の末尾。エンジンは計測用の要素を1つのページで共有する。 */
let queueTail: Promise<void> = Promise.resolve();
/** 描画ページを所有するコンテキスト。未使用ならundefined。 */
let browserContext: BrowserContext | undefined;
/** エンジンを読み込み済みのページ。 */
let rendererPage: Page | undefined;

/** 描画の条件。 */
export interface PlantUmlRenderOptions {
    /** 配色。文書側に見た目の指定がある図には当てない。 */
    theme: PlantUmlTheme;
    /** CSSのフォント指定。空文字ならエンジンの既定。 */
    fontFamily: string;
    /** SVG内のIDに付ける接頭辞。1つの出力の中で一意にする。 */
    idPrefix: string;
    /** 描画スクリプト（plantuml-engine.js）のパス。 */
    enginePath: string;
    /** 描画に使うブラウザーを取得する処理。 */
    acquireBrowser: () => Promise<Browser>;
    /** 中断の通知。 */
    signal?: AbortSignal;
    /** 図1つに許す時間（ミリ秒）。省略時は3分。 */
    timeoutMs?: number;
}

/**
 * PlantUMLの図を描画する。
 * @param source - コードブロックの本文。
 * @param options - 描画の条件。
 * @returns 無害化済みのSVG。
 * @throws 図に問題があれば{@link PlantUmlDiagramError}。中断とブラウザーの障害はそれ以外の例外で、文書全体を中断させる。
 */
export function renderPlantUml(source: string, options: PlantUmlRenderOptions): Promise<string> {
    const requested = generation;
    const result = queueTail.then(() => renderQueued(source, options, () => requested !== generation || Boolean(options.signal?.aborted)));
    queueTail = result.then(() => undefined, () => undefined);
    return result;
}

/**
 * 順番が来た図を描画する。時間切れと中断では、止まらない計算を終わらせるためにコンテキストごと破棄する。
 * @param source - コードブロックの本文。
 * @param options - 描画の条件。
 * @param isCancelled - 中断されたか、並んだ後に描画ページが閉じられたか。
 * @returns 無害化済みのSVG。
 */
async function renderQueued(source: string, options: PlantUmlRenderOptions, isCancelled: () => boolean): Promise<string> {
    const { signal } = options;
    const cancelled = (): Error => new Error('PlantUML rendering was cancelled.');
    if (isCancelled()) throw cancelled();
    if (source.length > MAX_SOURCE_CHARS) throw new PlantUmlDiagramError(`PlantUML source exceeds the ${MAX_SOURCE_CHARS} character limit.`);
    const page = await acquireRendererPage(options, isCancelled);
    if (isCancelled()) throw cancelled();

    const timeoutMs = options.timeoutMs ?? RENDER_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PlantUmlDiagramError(`PlantUML rendering timed out after ${timeoutMs}ms.`)), timeoutMs);
        onAbort = () => reject(cancelled());
        signal?.addEventListener('abort', onAbort, { once: true });
    });
    let result: PlantUmlEngineResult;
    try {
        const drawing = page.evaluate(({ text, theme, fontFamily, idPrefix }) => (globalThis as unknown as {
            mvePlantUmlEngine: { render: (text: string, theme: string, fontFamily: string, idPrefix: string) => Promise<PlantUmlEngineResult> }
        }).mvePlantUmlEngine.render(text, theme, fontFamily, idPrefix), {
            text: source, theme: options.theme, fontFamily: options.fontFamily, idPrefix: options.idPrefix
        });
        // 時間切れや中断の後にページを閉じると、この描画も失敗する。受け手がいない失敗としてプロセスを終わらせない。
        drawing.catch(() => undefined);
        result = await Promise.race([drawing, stopped]);
    } catch (error) {
        await resetRendererPage();
        if (isCancelled()) throw cancelled();
        if (error instanceof PlantUmlDiagramError) throw error;
        // ページは用意できていたため、描画中にページが落ちたのは図に起因する失敗として扱い、残りの図は新しいページで続ける。
        // ブラウザー自体の障害なら、次の図か出力の処理が失敗して文書全体が中断する。
        throw new PlantUmlDiagramError('PlantUML diagram could not be rendered.', { cause: error });
    } finally {
        clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
    if ('error' in result) {
        if (result.broken) await resetRendererPage();
        throw new PlantUmlDiagramError(result.error);
    }
    if (result.svg.length > MAX_SVG_CHARS) throw new PlantUmlDiagramError(`PlantUML SVG exceeds the ${MAX_SVG_CHARS} character limit.`);
    return result.svg;
}

/**
 * エンジンを読み込んだ隔離ページを返す。なければ作る。待ち行列の中からだけ呼ぶため、同時には作られない。
 * @param options - ブラウザーの取得方法とスクリプトのパス。
 * @param isCancelled - 描画が不要になったか。ブラウザーを待つ間に閉じられたら、コンテキストを作らない。
 * @returns 描画ページ。
 * @throws ブラウザーやスクリプトを用意できない場合。
 */
async function acquireRendererPage(options: PlantUmlRenderOptions, isCancelled: () => boolean): Promise<Page> {
    if (rendererPage && !rendererPage.isClosed()) return rendererPage;
    await resetRendererPage();
    try {
        const browser = await options.acquireBrowser();
        if (isCancelled()) throw new Error('PlantUML rendering was cancelled.');
        browserContext = await browser.newContext({ javaScriptEnabled: true });
        await browserContext.route('**/*', (route) => route.abort('blockedbyclient'));
        const page = await openPage(browserContext);
        await page.setContent(PAGE_HTML);
        await page.addScriptTag({ content: await readFile(options.enginePath, 'utf8') });
        if (!await page.evaluate(() => 'mvePlantUmlEngine' in globalThis)) throw new Error('The PlantUML engine did not start.');
        rendererPage = page;
        return page;
    } catch (error) {
        await resetRendererPage();
        throw new Error('PlantUML renderer could not be initialized.', { cause: error });
    }
}

/** 描画ページを破棄し、次の図で作り直せる状態へ戻す。 */
async function resetRendererPage(): Promise<void> {
    const context = browserContext;
    rendererPage = undefined;
    browserContext = undefined;
    await context?.close().catch(() => undefined);
}

/**
 * 描画ページを閉じ、待っている図を取り消す。未使用なら何もしない。
 * 取り消した図が後からブラウザーを起動し直すと、プロセスが終わらなくなるため、待ち行列が空になるまで待つ。
 */
export async function closePlantUmlRenderer(): Promise<void> {
    generation += 1;
    await resetRendererPage();
    await queueTail;
    await resetRendererPage();
}
