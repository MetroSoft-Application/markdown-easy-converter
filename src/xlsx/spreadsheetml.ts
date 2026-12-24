/**
 * @fileoverview セル配置（layout.ts）からSpreadsheetML（OOXML）の各パーツを作り、XLSXのZIPへまとめる。実行境界: Node（CLI）。
 * 入力は割り当て済みのセル・画像のバイト列・正規化済みの印刷設定だけで、ファイルを読まない。
 *
 * 守る不変条件:
 * - 要素の並び順はECMA-376のスキーマ順（worksheetの子要素、xfの属性など）に合わせる。順序違反はExcelで「修復」扱いになる。
 * - 文字列のセルはすべてインライン文字列（`t="inlineStr"`）にする。`001`・`1/2`などをExcelが数値・日付へ変えないため。
 * - 文字列はescapeXmlを通し、XMLとして不正な制御文字を除く。
 * - 出力に日時や乱数を含めず、同じ入力から同じバイト列を作る（DOCXと同じ）。
 */
import type { NormalizedPdfOptions, PdfTextAlign } from '../shared/protocol';
import { LITERAL_BRACE } from '../documentMetadata';
import { PAPER_DIMENSIONS_MM } from '../pdf';
import { escapeXml } from '../docx/mathml';
import { appPropertiesXml, corePropertiesXml, type DocxMedia } from '../docx/ooxml';
import { createZip, type ZipEntry } from '../docx/zip';
import { COLUMN_WIDTH_PX, MAX_COLUMN, MAX_ROW, ROW_HEIGHT_PT, sameFont, type XlsxBorderSide, type XlsxCell, type XlsxCellStyle, type XlsxFont, type XlsxRun, type XlsxSheetLayout } from './layout';
import type { DrawioDrawing } from './drawio';
import { drawioAnchorsXml } from './drawioXml';

/** XLSXパッケージの組み立てに必要な入力。 */
export interface XlsxBuildInput {
    /** 割り当て済みのセル配置。 */
    layout: XlsxSheetLayout;
    /** `DocxModel.images`と同じ添字の画像。取得できなかった画像はundefined（配置にも含まれない）。 */
    media: ReadonlyArray<DocxMedia | undefined>;
    /**
     * `DocxModel.images`と同じ添字の、図形にするdraw.ioの図（`--xlsx-drawio-shapes`の指定時だけ）。
     * 図がある添字は画像の代わりに図の要素ごとの図形を置き、画像のパーツを作らない。省略・undefinedの添字は画像のまま。
     */
    diagrams?: ReadonlyArray<DrawioDrawing | undefined>;
    /** PDFと共有する正規化済みのページ設定。ヘッダー/フッターは置換・プレースホルダー展開済み。 */
    options: NormalizedPdfOptions;
    /** 本文のフォント。標準スタイルのフォントになり、Excelの列幅の単位（数字の幅）もこのフォントで決まる。 */
    baseFont: XlsxFont;
    /** 文書プロパティのタイトル。シート名にも使う。 */
    title: string;
    /** `--language`の値。文書プロパティの言語に使う。 */
    language: string;
    /** 変換で失われた内容などの警告の追加先。 */
    warnings: string[];
    /**
     * 用紙の本文幅に入る方眼の列数（1以上）。印刷範囲の右端を少なくともここまで広げ、
     * 右の空いたセルへはみ出して表示される文字を、用紙に入る範囲まで印刷する。
     */
    pageColumns: number;
}

/** XML宣言。 */
const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
/** SpreadsheetMLの名前空間。 */
const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
/** 関係IDの名前空間。 */
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
/** 関係の種類。 */
const REL = {
    officeDocument: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
    core: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties',
    app: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties',
    worksheet: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet',
    styles: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
    drawing: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing',
    image: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
    hyperlink: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink'
} as const;
/**
 * 方眼の列幅（Excelの列幅の単位: 標準フォントの数字の幅の文字数）。12ptの本文で約24px（layout.tsのCOLUMN_WIDTH_PX）になる値。
 * 実際の画素数は標準フォントと表示環境で変わる。
 */
const COLUMN_WIDTH = 2.75;
/** CSSピクセルからEMUへの換算。1px = 1/96インチ = 9525EMU。 */
const EMU_PER_PIXEL = 9525;
/**
 * 用紙サイズのExcelの番号（ECMA-376のpaperSize）。B4・B5はJIS規格（PDFの寸法と同じ）。
 * A0・A1は番号がないため、用紙の寸法（paperWidth・paperHeight）だけで指定する。
 */
const PAPER_SIZE_CODES: Partial<Record<NormalizedPdfOptions['format'], number>> = {
    A2: 66, A3: 8, A4: 9, A5: 11, A6: 70, B4: 12, B5: 13
};
/**
 * 画像の右端の列を見積もるときの列幅（CSSピクセル）。Calcの実際の列幅（約22px）に合わせる。
 * 印刷範囲の右端に使い、広く見積もりすぎて空のページを作らず、狭く見積もりすぎて画像を切らないための値。
 */
const PRINT_AREA_COLUMN_PX = 22;
/** Excelのヘッダー・フッターの最大文字数。 */
const MAX_HEADER_FOOTER = 255;
/** Excelのシート名の最大文字数（UTF-16の単位）。 */
const MAX_SHEET_NAME = 31;

/**
 * セル配置からXLSXパッケージを作る。
 * @param input - セル配置、画像、設定。
 * @returns XLSXファイルのバイト列。
 */
export function buildXlsx(input: XlsxBuildInput): Buffer {
    input = { ...input, layout: clipToSheet(input.layout) };
    const styles = new StyleRegistry(input.baseFont);
    const sheetName = sheetNameFor(input.title);
    const sheetRels = new Relationships();
    const drawingRels = new Relationships();
    const drawing = drawingXml(input, drawingRels);
    const { xml: sheet, lastRow, lastColumn } = worksheetXml(input, styles, sheetRels, sheetName, drawing ? sheetRels.add(REL.drawing, '../drawings/drawing1.xml') : undefined);
    // 実際に置いた画像の形式だけを登録する（取得できても置かなかった画像・図形にした図のパーツは作らない）。
    const placed = new Set(input.layout.images.map((image) => image.image).filter((image) => !input.diagrams?.[image]));
    const extensions = [...new Set(input.media.flatMap((media, index) => media && placed.has(index) ? [media.extension] : []))].sort();
    const entries: ZipEntry[] = [
        { name: '[Content_Types].xml', data: contentTypesXml(extensions, Boolean(drawing)) },
        { name: '_rels/.rels', data: packageRelsXml() },
        { name: 'docProps/core.xml', data: corePropertiesXml(input.title, input.language) },
        { name: 'docProps/app.xml', data: appPropertiesXml() },
        { name: 'xl/workbook.xml', data: workbookXml(sheetName, lastRow, lastColumn) },
        { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml() },
        { name: 'xl/styles.xml', data: styles.toXml() },
        { name: 'xl/worksheets/sheet1.xml', data: sheet }
    ];
    if (!sheetRels.empty) entries.push({ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: sheetRels.toXml() });
    if (drawing) {
        entries.push({ name: 'xl/drawings/drawing1.xml', data: drawing });
        entries.push({ name: 'xl/drawings/_rels/drawing1.xml.rels', data: drawingRels.toXml() });
    }
    input.media.forEach((media, index) => {
        if (media && placed.has(index)) {
            entries.push({ name: `xl/media/image${index + 1}.${media.extension}`, data: media.data });
        }
    });
    return createZip(entries);
}

/**
 * セル配置から、Excelのシートの範囲（XFD列・1048576行）の外側を除く。割り当て側（layout.ts）が範囲内だけを書くため
 * 通常は何も変わらないが、範囲外の番地を1つでも書くとExcelがファイルを開けなくなるため、書き出しの直前でも確かめる。
 * 結合範囲は内側へ切り詰め、起点が外側の結合・リンク・画像は除く。
 * @param layout - セル配置。
 * @returns 範囲内だけのセル配置（入力は変更しない）。
 */
function clipToSheet(layout: XlsxSheetLayout): XlsxSheetLayout {
    /** 位置がシートの範囲内か。 */
    const inside = (row: number, column: number): boolean => row <= MAX_ROW && column <= MAX_COLUMN;
    const rows = new Map<number, Map<number, XlsxCell>>();
    for (const [row, cells] of layout.rows) {
        if (row > MAX_ROW) continue;
        rows.set(row, new Map([...cells].filter(([column]) => column <= MAX_COLUMN)));
    }
    return {
        ...layout,
        rows,
        rowHeights: new Map([...layout.rowHeights].filter(([row]) => row <= MAX_ROW)),
        merges: layout.merges
            .filter((range) => inside(range.top, range.left))
            .map((range) => ({ ...range, bottom: Math.min(range.bottom, MAX_ROW), right: Math.min(range.right, MAX_COLUMN) }))
            .filter((range) => range.bottom > range.top || range.right > range.left),
        images: layout.images.filter((image) => inside(image.row, image.column)),
        hyperlinks: layout.hyperlinks.filter((link) => inside(link.row, link.column) && (!link.location || inside(link.location.row, link.location.column))),
        rowBreaks: layout.rowBreaks.filter((row) => row <= MAX_ROW)
    };
}

/**
 * 1つのパーツが持つ関係（画像・リンク・描画）を管理する。
 */
class Relationships {
    /** 関係の一覧。 */
    private readonly entries: Array<{ id: string; type: string; target: string; external: boolean }> = [];

    /**
     * 関係を追加する。
     * @param type - 関係の種類。
     * @param target - 対象（パーツからの相対パス、または外部URL）。
     * @param external - 外部の対象ならtrue。
     * @returns 関係ID。
     */
    add(type: string, target: string, external = false): string {
        const id = `rId${this.entries.length + 1}`;
        this.entries.push({ id, type, target, external });
        return id;
    }

    /** @returns 関係パーツ（.rels）のXML。 */
    toXml(): string {
        const items = this.entries.map((entry) => `<Relationship Id="${entry.id}" Type="${entry.type}" Target="${escapeXml(entry.target)}"${entry.external ? ' TargetMode="External"' : ''}/>`).join('');
        return `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items}</Relationships>`;
    }

    /** @returns 関係が1件もなければtrue。 */
    get empty(): boolean {
        return this.entries.length === 0;
    }
}

/**
 * セルの書式を、styles.xmlのfont・fill・border・cellXfsへ重複なく登録する。
 * 0番の書式は標準スタイル（本文のフォント）で、列幅の単位もこのフォントで決まる。
 */
class StyleRegistry {
    /** フォントのXMLと番号。 */
    private readonly fonts = new Map<string, number>();
    /** 背景のXMLと番号。0・1番はExcelが予約する（none・gray125）。 */
    private readonly fills = new Map<string, number>([['<fill><patternFill patternType="none"/></fill>', 0], ['<fill><patternFill patternType="gray125"/></fill>', 1]]);
    /** 罫線のXMLと番号。0番は罫線なし。 */
    private readonly borders = new Map<string, number>([['<border><left/><right/><top/><bottom/><diagonal/></border>', 0]]);
    /** cellXfsのxfのXMLと番号。 */
    private readonly xfs = new Map<string, number>();

    /** @param baseFont - 標準スタイルのフォント。 */
    constructor(baseFont: XlsxFont) {
        this.fonts.set(fontXml(baseFont, 'font'), 0);
        this.xfs.set('<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>', 0);
    }

    /**
     * 書式を登録する。
     * @param style - セルの書式。
     * @returns cellXfsの番号（セルのs属性）。
     */
    register(style: XlsxCellStyle): number {
        const fontId = indexOf(this.fonts, fontXml(style.font, 'font'));
        const fillId = style.fill ? indexOf(this.fills, `<fill><patternFill patternType="solid"><fgColor rgb="FF${style.fill}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
        const borderId = style.border ? indexOf(this.borders, borderXml(style.border)) : 0;
        const alignment = style.horizontal || style.vertical || style.wrap
            ? `<alignment${style.horizontal ? ` horizontal="${style.horizontal}"` : ''}${style.vertical ? ` vertical="${style.vertical}"` : ''}${style.wrap ? ' wrapText="1"' : ''}/>`
            : '';
        const applied = `${fontId ? ' applyFont="1"' : ''}${fillId ? ' applyFill="1"' : ''}${borderId ? ' applyBorder="1"' : ''}${alignment ? ' applyAlignment="1"' : ''}`;
        const xf = alignment
            ? `<xf numFmtId="0" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${applied}>${alignment}</xf>`
            : `<xf numFmtId="0" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${applied}/>`;
        return indexOf(this.xfs, xf);
    }

    /** @returns styles.xml。 */
    toXml(): string {
        /** 番号順に並べた要素を、件数付きの親要素で包む。 */
        const list = (tag: string, map: Map<string, number>): string => `<${tag} count="${map.size}">${[...map.keys()].join('')}</${tag}>`;
        return `${XML_HEADER}<styleSheet xmlns="${MAIN_NS}">`
            + list('fonts', this.fonts) + list('fills', this.fills) + list('borders', this.borders)
            + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
            + list('cellXfs', this.xfs)
            + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
            + '<dxfs count="0"/><tableStyles count="0"/></styleSheet>';
    }
}

/**
 * 対応表に値を登録し、番号を返す。既にあれば同じ番号を返す。番号は登録順で、Mapの並びがXMLの並びと一致する。
 * @param map - 対応表。
 * @param key - 登録する値。
 * @returns 番号。
 */
function indexOf(map: Map<string, number>, key: string): number {
    let index = map.get(key);
    if (index === undefined) {
        index = map.size;
        map.set(key, index);
    }
    return index;
}

/**
 * フォントのXMLを作る。styles.xmlのfontとリッチテキストのrPrで同じ子要素を使う（名前の要素だけ異なる）。
 * 子要素の順はExcelが書き出す順（b・i・strike・u・vertAlign・sz・color・name）に合わせる。
 * @param font - フォント。
 * @param tag - `font`（styles.xml）または`rPr`（リッチテキスト）。
 * @returns XML。
 */
function fontXml(font: XlsxFont, tag: 'font' | 'rPr'): string {
    return `<${tag}>${font.bold ? '<b/>' : ''}${font.italic ? '<i/>' : ''}${font.strike ? '<strike/>' : ''}${font.underline ? '<u/>' : ''}`
        + `${font.vertAlign ? `<vertAlign val="${font.vertAlign}"/>` : ''}<sz val="${roundSize(font.size)}"/><color rgb="FF${font.color}"/>`
        + `<${tag === 'font' ? 'name' : 'rFont'} val="${escapeXml(font.name)}"/></${tag}>`;
}

/**
 * 文字サイズを0.5pt単位へ丸める。Excelは0.5pt単位でしか表示しないため、丸めないと同じ見た目の書式が別々に登録される。
 * @param size - 文字サイズ（pt）。
 * @returns 丸めた文字サイズ（1pt以上）。
 */
function roundSize(size: number): number {
    return Math.max(1, Math.round(size * 2) / 2);
}

/**
 * 罫線のXMLを作る。子要素はleft・right・top・bottom・diagonalの順。
 * @param border - 罫線。
 * @returns XML。
 */
function borderXml(border: NonNullable<XlsxCellStyle['border']>): string {
    /** 1辺のXMLを作る。 */
    const side = (tag: string, value: XlsxBorderSide | undefined): string => value
        ? `<${tag} style="${value.style}"><color rgb="FF${value.color}"/></${tag}>`
        : `<${tag}/>`;
    return `<border>${side('left', border.left)}${side('right', border.right)}${side('top', border.top)}${side('bottom', border.bottom)}<diagonal/></border>`;
}

/**
 * 0始まりの列番号をExcelの列名（A、B、…、Z、AA、…）にする。
 * @param column - 列番号。
 * @returns 列名。
 */
export function columnName(column: number): string {
    let name = '';
    for (let current = column + 1; current > 0; current = Math.floor((current - 1) / 26)) name = String.fromCharCode(65 + (current - 1) % 26) + name;
    return name;
}

/**
 * 0始まりの位置をExcelの番地（A1形式）にする。
 * @param row - 行番号。
 * @param column - 列番号。
 * @returns 番地。
 */
export function cellName(row: number, column: number): string {
    return `${columnName(column)}${row + 1}`;
}

/**
 * 文書のタイトルを、Excelのシート名として使える文字列にする。使えない文字（`[]:*?/\`）を除き、
 * 先頭・末尾の`'`を除いて31文字（UTF-16の単位、サロゲートペアを分けない）までにする。空や予約名なら`Sheet1`。
 * @param title - 文書のタイトル。
 * @returns シート名。
 */
export function sheetNameFor(title: string): string {
    let name = title.replace(/[[\]:*?/\\]/g, '').replace(/[\u0000-\u001F]/g, '').trim().replace(/^'+|'+$/g, '').trim();
    if (name.length > MAX_SHEET_NAME) {
        name = name.slice(0, MAX_SHEET_NAME);
        if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1);
        name = name.trim().replace(/'+$/, '');
    }
    return !name || name.toLowerCase() === 'history' ? 'Sheet1' : name;
}

/**
 * ワークシートのXMLを作る。
 * @param input - 組み立ての入力。
 * @param styles - 書式の登録先。
 * @param rels - シートの関係（外部リンク）の登録先。
 * @param sheetName - シート名。文書内リンクの飛び先の参照に使う。
 * @param drawingId - 画像の描画パーツの関係ID。画像がなければundefined。
 * @returns sheet1.xmlと、セル・画像が使う最後の行・列（0始まり、印刷範囲に使う）。
 */
function worksheetXml(
    input: XlsxBuildInput, styles: StyleRegistry, rels: Relationships, sheetName: string, drawingId: string | undefined
): { xml: string; lastRow: number; lastColumn: number } {
    const layout = input.layout;
    const rowNumbers = [...new Set([...layout.rows.keys(), ...layout.rowHeights.keys()])].sort((left, right) => left - right);
    let lastRow = 0;
    let lastColumn = 0;
    const rows = rowNumbers.map((row) => {
        const cells = [...(layout.rows.get(row) ?? new Map<number, XlsxCell>()).entries()].sort(([left], [right]) => left - right);
        const height = layout.rowHeights.get(row);
        lastRow = Math.max(lastRow, row);
        const cellXml = cells.map(([column, cell]) => {
            lastColumn = Math.max(lastColumn, column);
            return cellXmlFor(row, column, cell, styles.register(cell.style));
        }).join('');
        const heightAttributes = height && height !== ROW_HEIGHT_PT ? ` ht="${height}" customHeight="1"` : '';
        return `<row r="${row + 1}"${heightAttributes}>${cellXml}</row>`;
    }).join('');
    // 使ったセルが左に寄っていても、用紙の本文幅までは印刷範囲に含める（はみ出した文字を途中で切らない）。
    lastColumn = Math.max(lastColumn, input.pageColumns - 1);
    for (const image of layout.images) {
        lastRow = Math.max(lastRow, image.row + Math.ceil((image.rowOffsetPx + image.heightPx) / (ROW_HEIGHT_PT * 4 / 3)) - 1);
        lastColumn = Math.max(lastColumn, image.column + Math.ceil((image.columnOffsetPx + image.widthPx) / PRINT_AREA_COLUMN_PX) - 1);
    }
    // 右端・下端の画像の見積もりがシートの範囲を超えても、番地は範囲内に収める。
    lastRow = Math.min(lastRow, MAX_ROW);
    lastColumn = Math.min(lastColumn, MAX_COLUMN);
    const merges = layout.merges.length
        ? `<mergeCells count="${layout.merges.length}">${layout.merges.map((range) => `<mergeCell ref="${cellName(range.top, range.left)}:${cellName(range.bottom, range.right)}"/>`).join('')}</mergeCells>`
        : '';
    const sheetReference = `'${sheetName.replace(/'/g, "''")}'`;
    const links = layout.hyperlinks.map((link) => {
        const ref = cellName(link.row, link.column);
        if (link.location) return `<hyperlink ref="${ref}" location="${escapeXml(`${sheetReference}!${cellName(link.location.row, link.location.column)}`)}"/>`;
        return `<hyperlink ref="${ref}" r:id="${rels.add(REL.hyperlink, link.href ?? '', true)}"/>`;
    }).join('');
    const options = input.options;
    /** mmをインチへ換算する（pageMarginsの単位）。 */
    const inches = (mm: number): number => Math.round(mm / 25.4 * 10000) / 10000;
    const margins = options.margins;
    const header = headerFooterText(options.header, options.headerAlign, options.headerFooterFontSize, input.warnings);
    const footer = headerFooterText(options.footer, options.footerAlign, options.headerFooterFontSize, input.warnings);
    const breaks = layout.rowBreaks.length
        ? `<rowBreaks count="${layout.rowBreaks.length}" manualBreakCount="${layout.rowBreaks.length}">${layout.rowBreaks.map((row) => `<brk id="${row}" max="16383" man="1"/>`).join('')}</rowBreaks>`
        : '';
    const xml = `${XML_HEADER}<worksheet xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">`
        + `<dimension ref="A1:${cellName(lastRow, lastColumn)}"/>`
        + '<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>'
        + `<sheetFormatPr defaultRowHeight="${ROW_HEIGHT_PT}" customHeight="1"/>`
        + `<cols><col min="1" max="16384" width="${COLUMN_WIDTH}" customWidth="1"/></cols>`
        + `<sheetData>${rows}</sheetData>`
        + merges
        + (links ? `<hyperlinks>${links}</hyperlinks>` : '')
        + `<pageMargins left="${inches(margins.left)}" right="${inches(margins.right)}" top="${inches(margins.top)}" bottom="${inches(margins.bottom)}"`
        + ` header="${inches(margins.top / 3)}" footer="${inches(margins.bottom / 3)}"/>`
        + pageSetupXml(options)
        + (header || footer ? `<headerFooter>${header ? `<oddHeader>${escapeXml(header)}</oddHeader>` : ''}${footer ? `<oddFooter>${escapeXml(footer)}</oddFooter>` : ''}</headerFooter>` : '')
        + breaks
        + (drawingId ? `<drawing r:id="${drawingId}"/>` : '')
        + '</worksheet>';
    return { xml, lastRow, lastColumn };
}

/**
 * 1つのセルのXMLを作る。文字列はインライン文字列にし、1つの書式だけならリッチテキストにしない。
 * @param row - 行番号。
 * @param column - 列番号。
 * @param cell - セル。
 * @param styleId - cellXfsの番号。
 * @returns c要素。
 */
function cellXmlFor(row: number, column: number, cell: XlsxCell, styleId: number): string {
    const ref = cellName(row, column);
    const style = styleId ? ` s="${styleId}"` : '';
    const runs = cell.runs.filter((run) => run.text.length > 0);
    if (!runs.length) return `<c r="${ref}"${style}/>`;
    return `<c r="${ref}"${style} t="inlineStr"><is>${inlineStringXml(runs, cell.style.font)}</is></c>`;
}

/**
 * インライン文字列の中身を作る。すべての文字列がセルのフォントと同じなら単純な文字列にする。
 * リッチテキストでは、各区間にフォントのすべての項目を書く（省略した項目はセルの書式ではなく既定値になるため）。
 * @param runs - 文字列。
 * @param cellFont - セルのフォント。
 * @returns is要素の中身。
 */
function inlineStringXml(runs: readonly XlsxRun[], cellFont: XlsxFont): string {
    if (runs.every((run) => sameFont(run.font, cellFont))) return `<t xml:space="preserve">${escapeXml(runs.map((run) => run.text).join(''))}</t>`;
    return runs.map((run) => `<r>${fontXml(run.font, 'rPr')}<t xml:space="preserve">${escapeXml(run.text)}</t></r>`).join('');
}

/**
 * 用紙の設定を作る。番号のある用紙は番号だけを、番号のないA0・A1は寸法（paperWidth・paperHeight）だけを書く。
 * 寸法の属性は新しい版の仕様で追加されたもので、番号と併記すると古いExcelが読み飛ばす・解釈が分かれるおそれがあるため、
 * 番号で表せる用紙には書かない。
 * @param options - 正規化済みの設定。
 * @returns pageSetup要素。
 */
function pageSetupXml(options: NormalizedPdfOptions): string {
    const code = PAPER_SIZE_CODES[options.format];
    if (code) return `<pageSetup paperSize="${code}" orientation="${options.orientation}"/>`;
    const portrait = PAPER_DIMENSIONS_MM[options.format];
    return `<pageSetup paperHeight="${portrait.height}mm" paperWidth="${portrait.width}mm" orientation="${options.orientation}"/>`;
}

/**
 * ヘッダー・フッターをExcelの書式コードにする。`&`は`&&`、`{page}`・`{pages}`は`&P`・`&N`にし、
 * エスケープされた波括弧（LITERAL_BRACE）は文字の`{`へ戻す（PDF・DOCXと同じ）。文字サイズは`&nn`で指定する。
 * @param value - プレースホルダー展開・置換済みの文字列。
 * @param align - 文字揃え。
 * @param fontSize - 文字サイズ（pt）。
 * @param warnings - 長すぎて切り詰めた場合の警告の追加先。
 * @returns 書式コード。空ならundefined。
 */
function headerFooterText(value: string, align: PdfTextAlign, fontSize: number, warnings: string[]): string | undefined {
    if (!value) return undefined;
    const body = value.split(/(\{pages?\})/).map((part) => {
        if (part === '{page}') return '&P';
        if (part === '{pages}') return '&N';
        return part.replaceAll(LITERAL_BRACE, '{').replace(/&/g, '&&');
    }).join('');
    // `&nn`の直後に数字が続くと文字サイズの一部と解釈されるため、その場合は既定フォントの指定（&"-,Regular"）で区切る。
    const size = `&${Math.max(1, Math.round(fontSize))}`;
    const prefix = `&${align === 'center' ? 'C' : align === 'right' ? 'R' : 'L'}${size}${/^\d/.test(body) ? '&"-,Regular"' : ''}`;
    let text = prefix + body;
    if (text.length > MAX_HEADER_FOOTER) {
        warnings.push(`A header or footer longer than ${MAX_HEADER_FOOTER} characters was truncated for Excel.`);
        text = text.slice(0, MAX_HEADER_FOOTER).replace(/&+$/, (ampersands) => ampersands.length % 2 ? ampersands.slice(0, -1) : ampersands);
    }
    return text;
}

/**
 * 画像の描画パーツを作る。各画像は左上をセルに固定し（oneCellAnchor）、大きさは描画結果の寸法のまま置く。
 * セルの幅・高さが変わっても画像の大きさが変わらないようにするため。
 * draw.ioの図（input.diagrams）は、同じ位置・大きさの枠に、要素ごとにセルへ固定した図形として置く（drawioXml.ts）。
 * @param input - 組み立ての入力。
 * @param rels - 描画パーツの関係（画像）の登録先。
 * @returns drawing1.xml。画像・図がなければundefined。
 */
function drawingXml(input: XlsxBuildInput, rels: Relationships): string | undefined {
    const placements = input.layout.images.filter((image) => input.media[image.image] || input.diagrams?.[image.image]);
    if (!placements.length) return undefined;
    const imageIds = new Map<number, string>();
    // 図形のIDは描画パーツ全体で一意にする。draw.ioの図は1つの図で多数のIDを使うため、画像と共通の連番にする。
    let lastId = 1;
    /** 次の図形のIDを返す。 */
    const nextId = (): number => ++lastId;
    const rowTop = rowTopPixels(input.layout);
    const rowAt = rowAtPixels(rowTop);
    let diagramCount = 0;
    // 画像の名前（Picture N）は画像だけの連番にし、draw.ioの図があっても番号を飛ばさない。
    let pictureCount = 0;
    const anchors = placements.map((placement) => {
        const diagram = input.diagrams?.[placement.image];
        if (diagram) {
            diagramCount += 1;
            return drawioAnchorsXml(diagram, {
                widthPx: placement.widthPx, heightPx: placement.heightPx,
                sheetXPx: placement.column * COLUMN_WIDTH_PX + placement.columnOffsetPx,
                sheetYPx: rowTop(placement.row) + placement.rowOffsetPx,
                locate: (xPx, yPx) => {
                    // 範囲外の番地を書くとExcelが開けないため、シートの最後の列・行で止める（その先はずれを大きくして位置を保つ）。
                    const column = Math.min(MAX_COLUMN, Math.floor(xPx / COLUMN_WIDTH_PX));
                    const row = rowAt(yPx);
                    return { column, row, columnOffsetPx: xPx - column * COLUMN_WIDTH_PX, rowOffsetPx: yPx - rowTop(row) };
                }
            }, { nextId, baseFont: input.baseFont.name, name: `draw.io ${diagramCount}`, alt: placement.alt });
        }
        const media = input.media[placement.image]!;
        let relationship = imageIds.get(placement.image);
        if (!relationship) {
            relationship = rels.add(REL.image, `../media/image${placement.image + 1}.${media.extension}`);
            imageIds.set(placement.image, relationship);
        }
        const width = placement.widthPx * EMU_PER_PIXEL;
        const height = placement.heightPx * EMU_PER_PIXEL;
        const shapeId = nextId();
        const id = ++pictureCount;
        return '<xdr:oneCellAnchor>'
            + `<xdr:from><xdr:col>${placement.column}</xdr:col><xdr:colOff>${Math.round(placement.columnOffsetPx * EMU_PER_PIXEL)}</xdr:colOff><xdr:row>${placement.row}</xdr:row><xdr:rowOff>${Math.round(placement.rowOffsetPx * EMU_PER_PIXEL)}</xdr:rowOff></xdr:from>`
            + `<xdr:ext cx="${width}" cy="${height}"/>`
            + `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${shapeId}" name="Picture ${id}" descr="${escapeXml(placement.alt)}"/>`
            + '<xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>'
            + `<xdr:blipFill><a:blip r:embed="${relationship}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>`
            + `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>`
            + '</xdr:pic><xdr:clientData/></xdr:oneCellAnchor>';
    }).join('');
    return `${XML_HEADER}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"`
        + ` xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL_NS}">${anchors}</xdr:wsDr>`;
}

/**
 * シート上の縦の位置（シートの上端からのCSSピクセル）を含む行を求める関数を作る。draw.ioの図の各要素を置くセルに使う。
 * 行の上端（rowTop）は行の番号に対して増え続けるため、二分探索で求める（行の高さの指定の数をKとして、1回あたりO(K log 行数)）。
 * @param rowTop - 行の上端の位置を求める関数（rowTopPixelsの結果）。
 * @returns 位置（0以上）を受け取り、rowTop(row) <= 位置 < rowTop(row + 1) となる行（0始まり）を返す関数。
 * 高さの指定がない行は標準の行の高さとして求める。Excelの最後の行（MAX_ROW）より下にはしない。
 */
function rowAtPixels(rowTop: (row: number) => number): (yPx: number) => number {
    return (yPx) => {
        let low = 0;
        let high = 1;
        // 探索の上限を、位置を含む行より下になるまで倍々に広げる。
        while (high <= MAX_ROW && rowTop(high) <= yPx) high = Math.min(MAX_ROW + 1, high * 2);
        while (high - low > 1) {
            const middle = Math.floor((low + high) / 2);
            if (rowTop(middle) <= yPx) low = middle;
            else high = middle;
        }
        return low;
    };
}

/**
 * 行の上端の位置（シートの左上からのCSSピクセル）を求める関数を作る。draw.ioの図の各要素の位置（xfrmのoff）とセルに使う。
 * @param layout - セル配置（既定と異なる行の高さを含む）。
 * @returns 行番号（0始まり）から上端の位置を返す関数。
 */
function rowTopPixels(layout: XlsxSheetLayout): (row: number) => number {
    const custom = [...layout.rowHeights].sort(([left], [right]) => left - right);
    return (row) => custom.reduce((top, [index, height]) => index < row ? top + (height - ROW_HEIGHT_PT) * 4 / 3 : top, row * ROW_HEIGHT_PT * 4 / 3);
}

/**
 * ブックのXMLを作る。シートは1枚。印刷範囲を、セル・画像が使う範囲と用紙の本文幅の広い方に固定する。
 * 印刷範囲がないとCalcは右へはみ出した文字の分まで（何も印刷しない）ページを作るため。
 * @param sheetName - シート名。
 * @param lastRow - 最後の行（0始まり）。
 * @param lastColumn - 最後の列（0始まり）。
 * @returns workbook.xml。
 */
function workbookXml(sheetName: string, lastRow: number, lastColumn: number): string {
    const area = `'${sheetName.replace(/'/g, "''")}'!$A$1:$${columnName(lastColumn)}$${lastRow + 1}`;
    return `${XML_HEADER}<workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">`
        + '<bookViews><workbookView activeTab="0"/></bookViews>'
        + `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>`
        + `<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">${escapeXml(area)}</definedName></definedNames></workbook>`;
}

/** @returns ブックの関係（シート・書式）。 */
function workbookRelsXml(): string {
    return `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
        + `<Relationship Id="rId1" Type="${REL.worksheet}" Target="worksheets/sheet1.xml"/>`
        + `<Relationship Id="rId2" Type="${REL.styles}" Target="styles.xml"/></Relationships>`;
}

/** @returns パッケージの関係（ブック・文書プロパティ）。 */
function packageRelsXml(): string {
    return `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
        + `<Relationship Id="rId1" Type="${REL.officeDocument}" Target="xl/workbook.xml"/>`
        + `<Relationship Id="rId2" Type="${REL.core}" Target="docProps/core.xml"/>`
        + `<Relationship Id="rId3" Type="${REL.app}" Target="docProps/app.xml"/></Relationships>`;
}

/**
 * パーツの種類（[Content_Types].xml）を作る。
 * @param extensions - 含まれる画像の拡張子。
 * @param drawing - 描画パーツがあるときtrue。
 * @returns XML。
 */
function contentTypesXml(extensions: readonly string[], drawing: boolean): string {
    const imageTypes: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp' };
    /** 個別のパーツの種類を作る。 */
    const override = (part: string, type: string): string => `<Override PartName="${part}" ContentType="${type}"/>`;
    const main = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
    return `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + extensions.map((extension) => `<Default Extension="${extension}" ContentType="${imageTypes[extension]}"/>`).join('')
        + override('/xl/workbook.xml', `${main}.sheet.main+xml`)
        + override('/xl/worksheets/sheet1.xml', `${main}.worksheet+xml`)
        + override('/xl/styles.xml', `${main}.styles+xml`)
        + (drawing ? override('/xl/drawings/drawing1.xml', 'application/vnd.openxmlformats-officedocument.drawing+xml') : '')
        + override('/docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml')
        + override('/docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml')
        + '</Types>';
}
