/**
 * @fileoverview 公式のPlantUMLエンジン（@plantuml/core）で図を描き、無害化したSVGを返す。
 * 実行境界: 通信を遮断した隔離ブラウザーページ（plantUml.ts）。エンジンが文字幅の計測にDOMを使うため、Workerではなくページで動かす。
 * 入出力: `globalThis.mvePlantUmlEngine.render`が、ソースと配色を受け取り、SVGまたは安全な失敗理由を返す。
 * 不変条件: 利用者のソースに由来するスクリプト、外部参照、イベント属性を、返すSVGへ残さない。失敗理由にソース本文を含めない。
 */
import '@plantuml/core/viz-global.js';
import '@plantuml/core/emoji.js';
import '@plantuml/core/themes.js';
import '@plantuml/core/openiconic.js';
import { renderToString } from '@plantuml/core/plantuml.js';
import DOMPurify from 'dompurify';
import {
    NEAR_BLACK, PLANTUML_THEMES, hasForeignColor, hasOwnPlantUmlStyle, insertPlantUmlStyle, plantUmlErrorReason, plantUmlStyle,
    revealBlackBackground, wrapPlantUmlSource, type PlantUmlTheme
} from '../shared/plantUmlSource';

/** 1つの図の描画結果。`error`は図の失敗理由、`broken`はエンジンの内部状態を信用できなくなったことを表す。 */
export type PlantUmlEngineResult = { svg: string } | { error: string; broken?: true };

/**
 * Viz.jsがグローバルに現れない束ね方に変わると、エンジンは警告だけで別の配置エンジンへ切り替え、図の配置が変わる。
 * 気づかずに配布しないよう、読み込みの時点で失敗させる。
 */
if (typeof (globalThis as unknown as { Viz?: { instance?: unknown } }).Viz?.instance !== 'function') {
    throw new Error('The Graphviz layout engine was not loaded.');
}

/**
 * 外部の画像を取りに行かせないため、画像の参照は埋め込みの画像だけを残す。
 * エンジンは危険なリンク先を空にするため、自分自身へのリンクにならないよう属性ごと除く。
 */
DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    if (!/^(?:xlink:)?href$/i.test(data.attrName)) return;
    const image = /^(?:image|feimage)$/i.test(node.nodeName);
    if (image ? !/^data:image\//i.test(data.attrValue) : !data.attrValue) data.keepAttr = false;
});

/** 図の種類の記憶を消すために描く、`@startuml`以外の最小の図。 */
const RESET_SOURCE = '@startmindmap\n* x\n@endmindmap';

/**
 * エンジンへ1つの図を渡す。エンジンは直前の`@startuml`の図の種類を記憶し、次の図でも先に試す。そのままでは、クラス図の後の
 * `A -> B`（シーケンス図）がクラス図になるなど、文書内の順序で図が変わる。別の種類の図を先に描いて記憶を消す。
 * @param source - `@start`から`@end`までのソース。
 * @returns エンジンが生成したSVG。
 * @throws エンジンが内部エラーを報告した場合。
 */
async function draw(source: string): Promise<string> {
    await drawRaw(RESET_SOURCE);
    return drawRaw(source);
}

/**
 * エンジンを1回呼ぶ。
 * @param source - `@start`から`@end`までのソース。
 * @returns エンジンが生成したSVG。
 * @throws エンジンが内部エラーを報告した場合。
 */
function drawRaw(source: string): Promise<string> {
    return new Promise((resolve, reject) => {
        renderToString(source.split('\n'), resolve, (message) => reject(new Error(message)), { maxSvgSize: 0 });
    });
}

/**
 * SVGがエンジンの作るエラー画像なら、利用者へ示す理由を返す。エンジンは構文エラーも成功として返すため、中身で見分ける。
 * @param root - エンジンが生成したSVGの最上位の要素。
 * @param addedLines - 利用者のソースの前に足した行数。
 * @returns 図を描けなかった理由。正常な図ならundefined。
 */
function errorOf(root: Element, addedLines: number): string | undefined {
    if (root.tagName !== 'svg') return 'PlantUML returned invalid SVG.';
    return plantUmlErrorReason(Array.from(root.querySelectorAll('text'), (text) => ({
        text: text.textContent ?? '', color: text.getAttribute('fill') ?? ''
    })), addedLines);
}

/**
 * SVGの文字列を要素にする。
 * @param svg - エンジンが生成したSVG。
 * @returns 最上位の要素。
 */
function parseSvg(svg: string): Element {
    return new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
}

/**
 * SVGを無害化し、ほかの図や文書とぶつかる属性を整える。文字の内容は変えない。
 * @param svg - エンジンが生成したSVG。
 * @param background - 図の背景色。
 * @param idPrefix - 参照されるIDに付ける接頭辞。
 * @returns 文書へ埋め込めるSVG。SVGの要素が残らなければundefined。
 */
function finish(svg: string, background: string, idPrefix: string): string | undefined {
    // styleは外部参照（url()）を含められるため、要素ごと除く。図の見た目は属性だけで表されている。
    // classは文書のCSSに当たり得る。data-*は要素名や、配色を足してずれた行番号を含むため、どちらも出力へ残さない。
    const body = DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['style'], FORBID_ATTR: ['class'], ALLOW_DATA_ATTR: false,
        ADD_TAGS: ['a'], ADD_ATTR: ['target'], RETURN_DOM: true
    });
    const root = body.querySelector('svg');
    if (!root) return undefined;
    // エンジンは白と黒の背景を省く。利用者のCSSで暗くしたページでも文字を読めるよう、背景を必ず付ける。
    root.setAttribute('style', `background:${background}`);
    for (const link of Array.from(root.querySelectorAll('a'))) {
        // 同じリンク先がxlink:hrefにも入る。出力の処理（リンク先の変換、EPUBでの除去）はhrefだけを扱うため、片方にそろえる。
        if (link.hasAttribute('href')) link.removeAttribute('xlink:href');
        link.removeAttribute('xlink:title');
    }
    // エンジンは1つの図の中でも同じIDを繰り返し、HTMLとEPUBでは重複したIDが誤りになる。参照されるグラデーションなどにだけIDを残す。
    const elements = Array.from(root.querySelectorAll('*'));
    const reference = /url\(\s*["']?#([^"')]+)["']?\s*\)/g;
    const used = new Set(elements.flatMap((element) => Array.from(element.attributes, (attribute) =>
        Array.from(attribute.value.matchAll(reference), (match) => match[1])).flat()));
    for (const element of elements) {
        if (element.id && !used.has(element.id)) element.removeAttribute('id');
        else if (element.id) element.id = `${idPrefix}-${element.id}`;
        for (const attribute of Array.from(element.attributes)) {
            if (attribute.value.includes('url(')) attribute.value = attribute.value.replace(reference, `url(#${idPrefix}-$1)`);
        }
    }
    return root.outerHTML;
}

/**
 * 図の中の図形、線、文字の色を集める。絵文字は固有の色のpathで描かれ、利用者の色指定ではないため除く。
 * 絵文字のpathは塗りと線が同じ色で、ノートやデータベースのpathは線が枠の色になるため、両者を見分けられる。
 * @param root - SVGの最上位の要素。
 * @param hasEmoji - ソースに絵文字の記法があるか。
 * @returns 色の一覧（重複を含む）。
 */
function colorsOf(root: Element, hasEmoji: boolean): string[] {
    return Array.from(root.querySelectorAll('[fill],[stroke]')).flatMap((element) => {
        const colors = [element.getAttribute('fill'), element.getAttribute('stroke')].filter((color): color is string => Boolean(color));
        return hasEmoji && element.tagName === 'path' && colors[0] === colors[1] ? [] : colors;
    });
}

/**
 * エンジンが省いた背景色を求める。
 * @param source - 元のソース。
 * @returns 文書側が図の背景を黒にしていれば黒、それ以外は白。
 */
async function omittedBackground(source: string): Promise<string> {
    const revealed = revealBlackBackground(source);
    if (!revealed) return '#ffffff';
    return parseSvg(await draw(revealed)).getAttribute('style')?.includes(NEAR_BLACK) ? '#000000' : '#ffffff';
}

/**
 * 図を描画する。文書側に見た目の指定がない図には、Mermaidと同じ配色を当てる。
 * 配色を当てた図がエラーになった場合は、配色を受け付けない種類の図である可能性があるため、元のソースのまま描き直す。
 * 暗い配色は、文書側が要素や文字に付けた色と重なると読めないことがある。そのような色がある図も、元のソースのまま描き直す。
 * 描き直しでもエラーなら、利用者のソースと行番号が一致する後者の理由を返す。
 * @param source - コードブロックの本文。
 * @param theme - 適用する配色。
 * @param fontFamily - CSSのフォント指定。空文字ならエンジンの既定（sans-serif）。
 * @param idPrefix - SVG内のIDに付ける接頭辞。1つの出力の中で一意にする。
 * @returns 無害化したSVG、または失敗理由。
 */
async function render(source: string, theme: PlantUmlTheme, fontFamily: string, idPrefix: string): Promise<PlantUmlEngineResult> {
    const wrapped = wrapPlantUmlSource(source);
    if ('error' in wrapped) return wrapped;
    try {
        const palette = PLANTUML_THEMES[theme];
        if (!hasOwnPlantUmlStyle(wrapped.source)) {
            const svg = await draw(insertPlantUmlStyle(wrapped.source, plantUmlStyle(palette, fontFamily)));
            const root = parseSvg(svg);
            const colored = theme === 'dark' && hasForeignColor(colorsOf(root, /<:[\w-]+:>/.test(source)), palette);
            const themed = errorOf(root, wrapped.addedLines) || colored ? undefined : finish(svg, palette.bg, idPrefix);
            if (themed) return { svg: themed };
        }
        const svg = await draw(wrapped.source);
        const error = errorOf(parseSvg(svg), wrapped.addedLines);
        if (error) return { error };
        const plain = finish(svg, await omittedBackground(wrapped.source), idPrefix);
        return plain ? { svg: plain } : { error: 'PlantUML returned invalid SVG.' };
    } catch (error) {
        // `@startuml`の中のnwdiagなどは、画像ではなくこの固定の文言の例外になる。
        if (error instanceof Error && /\bUnsupported diagram type$/.test(error.message)) {
            return { error: 'This PlantUML diagram type is not supported.', broken: true };
        }
        // ほかの内部エラーの文言はソースの断片を含み得るため出さない。続けて使うと次の図へ影響し得るため、ページを作り直させる。
        return { error: 'PlantUML diagram could not be rendered.', broken: true };
    }
}

(globalThis as unknown as { mvePlantUmlEngine: { render: typeof render } }).mvePlantUmlEngine = { render };
