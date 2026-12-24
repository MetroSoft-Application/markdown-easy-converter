/**
 * @fileoverview 描画済みHTMLからXLSX（Excel方眼紙）を作る。実行境界: Node（CLI）。Chromiumは共有ブラウザーを使う。
 *
 * 流れ: DOCXと同じ処理（renderDocumentModel）で印刷用HTMLを組版し、同じ抽出スクリプトで中間モデルと画像を得る。
 * Excelのセルは数式（OMML）を表示できないため、数式はすべて画像として抽出する（rasterMath）。
 * 得たモデルをlayout.tsで方眼のセルへ割り当て、spreadsheetml.tsでパッケージにまとめる。
 * `drawioShapes`の指定時は、draw.ioの図を埋め込んだSVG画像をdrawio.tsで図形の中間表現へ変換し、画像の代わりに図形として置く。
 * 変換できない図は、これまでどおりスクリーンショットの画像にして警告する。
 *
 * 不変条件: ページ内のスクリプトは実行しない、期限・キャンセル・コンテキストの解放はDOCXと同じ（renderDocumentModelが守る）。
 * ファイルへは書き込まない。
 */
import { normalizePdfOptions } from '../shared/protocol';
import { renderDocumentModel, type DocxExportRequest } from '../docx/render';
import { PAPER_DIMENSIONS_MM } from '../pdf';
import { bodyFontOf, COLUMN_WIDTH_PX, layoutSheet } from './layout';
import { buildXlsx } from './spreadsheetml';
import { convertDrawioSvg, type DrawioDrawing } from './drawio';
import { svgTextFromDataUrl } from './drawioSource';
import type { DocxImage } from '../docx/model';

/** XLSX出力の要求。DOCXと同じ本文・CSS・設定・画像方針・抽出スクリプトを使う。 */
export interface XlsxExportRequest extends DocxExportRequest {
    /**
     * trueなら、draw.ioの図を埋め込んだSVG画像（*.drawio.svgなど、ローカルのファイルまたはdata: URLのもの。リモートの画像は対象外）を
     * 編集できるExcelの図形にする（CLIの`--xlsx-drawio-shapes`）。既定はfalseで、すべての画像を画像として置く。
     */
    drawioShapes?: boolean;
}

/** XLSX出力の結果。 */
export interface XlsxExportResult {
    /** XLSXファイルのバイト列。 */
    xlsx: Buffer;
    /** 変換で失われた内容などの警告。呼び出し側が標準エラー・`--json`の結果へ渡す。 */
    warnings: string[];
}

/**
 * 描画済みHTMLからXLSXを作る。
 * @param request - 本文・CSS・設定・画像方針・期限・キャンセル。
 * @returns XLSXのバイト列と警告。
 * @throws Error - 期限切れ・キャンセル・ブラウザーの障害・抽出の失敗（文言は「XLSX …」）。画像1枚の失敗は警告にとどめる。
 */
export async function renderXlsx(request: XlsxExportRequest): Promise<XlsxExportResult> {
    const drawioShapes = request.drawioShapes === true;
    const { model, media, warnings } = await renderDocumentModel(request, { label: 'XLSX', extract: { rasterMath: true, svgSources: drawioShapes } });
    const diagrams = drawioShapes ? model.images.map((image) => drawioDiagramOf(image, warnings)) : [];
    const options = normalizePdfOptions(request.options);
    const columns = pageColumns(options);
    // 図形にできた図は、スクリーンショットに失敗していても置ける。
    const layout = layoutSheet({ model, available: media.map((item, index) => Boolean(item || diagrams[index])), pageColumns: columns });
    // 警告は段落・セルごとに積まれ件数に上限がないため、引数へ展開せず1件ずつ加える（引数の数の上限を超えないように）。
    for (const warning of layout.warnings) warnings.push(warning);
    const xlsx = buildXlsx({
        layout, media, diagrams, options, baseFont: bodyFontOf(model), title: request.title, language: request.language, warnings, pageColumns: columns
    });
    return { xlsx, warnings };
}

/**
 * 画像がdraw.ioの図なら図形の中間表現へ変換する。1つの図の失敗で文書全体を失敗させず、画像のまま置いて警告する。
 * @param image - 抽出した画像。
 * @param warnings - 警告の追加先。
 * @returns 変換した図。SVGでない・draw.ioの図でない・変換できない場合はundefined。
 */
function drawioDiagramOf(image: DocxImage, warnings: string[]): DrawioDrawing | undefined {
    if (!image.svgSource) return undefined;
    const svg = svgTextFromDataUrl(image.svgSource);
    if (!svg) return undefined;
    const label = image.alt ? `: ${image.alt.slice(0, 200)}` : '';
    try {
        const notes: string[] = [];
        const drawing = convertDrawioSvg(svg, notes);
        for (const note of notes) warnings.push(`${note}${label}`);
        return drawing;
    } catch (error) {
        const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0];
        warnings.push(`A draw.io diagram could not be converted to Excel shapes and was placed as a picture (${reason})${label}`);
        return undefined;
    }
}

/**
 * 用紙の本文幅に入る方眼の列数を求める。水平線とコードの背景の右端、印刷範囲の右端の最小値に使う。
 * @param options - 正規化済みの設定。
 * @returns 列数（1以上）。
 */
function pageColumns(options: ReturnType<typeof normalizePdfOptions>): number {
    const paper = PAPER_DIMENSIONS_MM[options.format];
    const widthMm = options.orientation === 'landscape' ? paper.height : paper.width;
    const contentMm = Math.max(10, widthMm - options.margins.left - options.margins.right);
    return Math.max(1, Math.floor(contentMm / 25.4 * 96 / COLUMN_WIDTH_PX));
}
