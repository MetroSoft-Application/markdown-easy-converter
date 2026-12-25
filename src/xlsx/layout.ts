/**
 * @fileoverview DOCXと共有する中間モデル（src/docx/model.ts）を、Excel方眼紙のセル配置へ割り当てる。実行境界: Node（CLI）。
 * 入力は抽出済みのモデルと画像の寸法だけで、ファイル・ブラウザーに触れない純粋な計算にする（単体で検証できるようにするため）。
 *
 * 守る不変条件:
 * - 折り返しは再現しない。段落は1行に出し、元の文書にある改行（`<br>`・コードの改行）だけで行を分ける。
 * - 字下げは列のずれで表す。列は構造上の深さ（引用・リストの入れ子、`depth`）と直前の見出しの段階から決め、
 *   CSSの字下げ幅（twip）は使わない。見出しh(n)は(n-1)列目、本文は直前の見出しの1列右、
 *   リスト項目は記号を親の本文と同じ列、文章をその1列右に置く。
 * - 文字列は数値・日付へ変換させない（書き出し側がすべて文字列のセルにする）。
 * - 表の1行はExcelの1行にする。列のマス数は内容の文字幅から求め、セルを結合する。
 * - 行・列の番号は0始まりで扱い、書き出し側でExcelの番地（1始まり）へ変換する。
 */
import type { DocxBlock, DocxImage, DocxInline, DocxListFormat, DocxModel, DocxParagraph, DocxRunStyle, DocxTable } from '../docx/model';

/** 方眼の行の高さ（pt）。本文の文字サイズ（既定12pt）が収まる高さ。 */
export const ROW_HEIGHT_PT = 18;
/** 方眼の行の高さ（CSSピクセル）。画像が占める行数の計算に使う。 */
export const ROW_HEIGHT_PX = ROW_HEIGHT_PT * 4 / 3;
/**
 * 方眼の列幅の目安（CSSピクセル）。Excelの列幅は標準フォントの数字の幅を単位にするため実際の幅は環境で変わる
 * （Calcで約22px）が、書き出し側はこの値に近くなる列幅を指定する。用紙の本文幅に入る列数の計算に使う
 * （実際の列が狭ければ、水平線とコードの背景は本文幅より短くなるだけで、用紙からははみ出さない）。
 * draw.ioの図を図形にする場合（spreadsheetml.ts）は、図の左上の横の位置の見積もりにも使う。図の要素どうしの位置関係は
 * 絶対位置で書くため、実際の列幅が違っても崩れない（図全体の位置が見積もりとの差の分だけずれ得る）。
 */
export const COLUMN_WIDTH_PX = 24;
/**
 * 画像の幅を列数へ換算するときの列幅（CSSピクセル）。実際の列幅（Calcで約22px）より狭く見積もり、
 * 表のセルの画像が隣の列へはみ出さないようにする。
 */
const IMAGE_COLUMN_PX = 20;
/** 表のセルの中の画像を、セルの左上の罫線から離す距離（CSSピクセル）。画像が罫線を隠さないようにする。 */
const CELL_IMAGE_INSET_PX = 3;
/**
 * 1列に収まる半角文字の数の見積もり。本文の半角文字を約8px、全角文字を2文字分と数え、
 * フォントの違い（Chromium・Excel・Calc）ではみ出さないよう、実際の3文字より少なく見積もる。
 */
const UNITS_PER_COLUMN = 2.5;
/** 表のセルの左右の余白（半角文字数）。 */
const CELL_PADDING_UNITS = 1;
/** 表の列が最低限使うマス数。1マスでは見出しの1文字も読みにくいため。 */
const MIN_TABLE_COLUMN_SPAN = 2;
/** Excelの最後の列（XFD、0始まり）。これより右のセル・結合・画像はExcelで開けない（Calcは黙って捨てる）ため書かない。 */
export const MAX_COLUMN = 16_383;
/** Excelの最後の行（1048576行目、0始まり）。 */
export const MAX_ROW = 1_048_575;
/** 上限を超えて書けなかった内容の警告。 */
const BEYOND_LIMIT_WARNING = 'Content beyond the Excel limit of 16384 columns or 1048576 rows was not written.';
/** 箇条書きの記号。入れ子の深さごとに循環させる（DOCXと同じ記号）。 */
const BULLETS = ['•', '◦', '▪'];
/** Excelの1つのセルに入る最大の文字数。 */
const MAX_CELL_TEXT = 32_767;
/** 表の罫線の色。DOCXの表の罫線と同じ色。 */
const TABLE_BORDER_COLOR = '888888';
/** 水平線の色の既定値。モデルに色がない場合に使う。 */
const RULE_COLOR = 'BBBBBB';

/** セルの文字の書式。Excelのフォント（styles.xmlのfont・リッチテキストのrPr）へそのまま写す。 */
export interface XlsxFont {
    /** フォント名。 */
    name: string;
    /** 文字サイズ（pt）。 */
    size: number;
    /** 文字色（`RRGGBB`）。 */
    color: string;
    /** 太字。 */
    bold?: boolean;
    /** 斜体。 */
    italic?: boolean;
    /** 下線。 */
    underline?: boolean;
    /** 取り消し線。 */
    strike?: boolean;
    /** 上付き・下付き。 */
    vertAlign?: 'superscript' | 'subscript';
}

/** 同じ書式の文字列。1つのセルの中で書式が変わる場合はリッチテキストになる。 */
export interface XlsxRun {
    /** 表示する文字列。セル内の改行は`\n`で表す。 */
    text: string;
    /** 文字の書式。 */
    font: XlsxFont;
}

/** 罫線の1辺。 */
export interface XlsxBorderSide {
    /** 線の種類。 */
    style: 'thin' | 'medium';
    /** 線の色（`RRGGBB`）。 */
    color: string;
}

/** セルの書式。書き出し側が同じ内容の書式を1つのcellXfsへまとめる。 */
export interface XlsxCellStyle {
    /** セルの既定のフォント。リッチテキストでない文字列はこの書式で表示される。 */
    font: XlsxFont;
    /** 背景色（`RRGGBB`）。 */
    fill?: string;
    /** 罫線。 */
    border?: { left?: XlsxBorderSide; right?: XlsxBorderSide; top?: XlsxBorderSide; bottom?: XlsxBorderSide };
    /** 横位置。左揃えは省略する。 */
    horizontal?: 'center' | 'right';
    /** 縦位置。省略時はExcelの既定（下揃え）。 */
    vertical?: 'top' | 'center' | 'bottom';
    /** セル内の改行を表示する。複数行のセル（表のセル内の改行）だけに付ける。 */
    wrap?: boolean;
}

/** 1つのセル。 */
export interface XlsxCell {
    /** 文字列。空なら書式だけのセル（背景・罫線）になる。 */
    runs: XlsxRun[];
    /** 書式。 */
    style: XlsxCellStyle;
}

/** セルの位置（0始まり）。 */
export interface XlsxCellRef {
    /** 行。 */
    row: number;
    /** 列。 */
    column: number;
}

/** 結合範囲（両端を含む、0始まり）。 */
export interface XlsxRange {
    /** 上端の行。 */
    top: number;
    /** 左端の列。 */
    left: number;
    /** 下端の行（含む）。 */
    bottom: number;
    /** 右端の列（含む）。 */
    right: number;
}

/** シートに置く画像。左上をセルに固定し、大きさは描画結果の寸法（CSSピクセル）のまま置く。 */
export interface XlsxImagePlacement {
    /** `DocxModel.images`の添字。 */
    image: number;
    /** 左上のセルの行。 */
    row: number;
    /** 左上のセルの列。 */
    column: number;
    /** 左上のセルの上端からのずれ（CSSピクセル）。表のセル内で、文字の下へ置く場合に使う。行の高さを超えない。 */
    rowOffsetPx: number;
    /** 左上のセルの左端からのずれ（CSSピクセル）。表のセル内で罫線から離す場合に使う。 */
    columnOffsetPx: number;
    /** 表示幅（CSSピクセル）。 */
    widthPx: number;
    /** 表示高さ（CSSピクセル）。 */
    heightPx: number;
    /** 代替テキスト。 */
    alt: string;
}

/** セルのハイパーリンク。外部URLか、シート内のセル（見出し）を指す。 */
export interface XlsxHyperlink extends XlsxCellRef {
    /** 外部URL。 */
    href?: string;
    /** シート内の飛び先。 */
    location?: XlsxCellRef;
}

/** 割り当ての結果。 */
export interface XlsxSheetLayout {
    /** 行番号から、列番号とセルへの対応。 */
    rows: Map<number, Map<number, XlsxCell>>;
    /** 既定（ROW_HEIGHT_PT）と異なる行の高さ（pt）。 */
    rowHeights: Map<number, number>;
    /** セルの結合。 */
    merges: XlsxRange[];
    /** 画像。 */
    images: XlsxImagePlacement[];
    /** ハイパーリンク。1つのセルに1つまで。 */
    hyperlinks: XlsxHyperlink[];
    /** この行の前で改ページする行番号（0始まり）。 */
    rowBreaks: number[];
    /** 変換で失われた内容などの警告。 */
    warnings: string[];
}

/** 割り当ての入力。 */
export interface XlsxLayoutInput {
    /** 抽出済みの中間モデル。数式は画像として抽出済み（rasterMath）であること。 */
    model: DocxModel;
    /** `model.images`と同じ添字で、画像を取得できたか。取得できなかった画像は代替テキストにする。 */
    available: readonly boolean[];
    /** 用紙の本文幅に入る列数（1以上）。水平線とコードの背景の右端に使う。 */
    pageColumns: number;
}

/** 割り当て中の状態。 */
interface LayoutState {
    /** 入力。 */
    input: XlsxLayoutInput;
    /** 結果。 */
    layout: XlsxSheetLayout;
    /** 次に書く行。 */
    row: number;
    /**
     * 本文の基準の列。直前の見出しの段階（h2の後なら2）で、見出しがなければ0。脚注の本文では固定の値にする。
     */
    base: number;
    /** 見出しで基準の列を変えるか。脚注の本文ではfalse。 */
    followHeadings: boolean;
    /** リストの番号ごとの、次に振る番号。 */
    listCounters: Map<number, number>;
    /** 見出しのブックマーク名から、見出しのセルへの対応。文書内リンクの飛び先になる。 */
    bookmarks: Map<string, XlsxCellRef>;
    /** 飛び先が後ろにある文書内リンク。すべて割り当てた後で解決する。 */
    pendingAnchors: Array<{ cell: XlsxCellRef; anchor: string }>;
    /** 何か書いた行があるか。最初の見出しの前には空行を入れない。 */
    started: boolean;
    /** 内容（文字・書式・画像）を置いた最後の行。見出しの前の空行を、表の後の空行と重ねないために使う。 */
    lastUsedRow: number;
    /** 次に書く行の前で改ページする。 */
    pageBreak: boolean;
    /** 上限を超えた内容の警告を出したか。同じ警告を繰り返さない。 */
    warnedLimit: boolean;
    /** 書式の基準。 */
    fonts: { body: XlsxFont; code: XlsxFont };
}

/**
 * 中間モデルをセル配置へ割り当てる。
 * @param input - モデル、画像の取得結果、用紙の列数。
 * @returns セル・結合・画像・リンク・改ページ・警告。
 */
export function layoutSheet(input: XlsxLayoutInput): XlsxSheetLayout {
    const base = input.model.base;
    const body = bodyFontOf(input.model);
    const state: LayoutState = {
        input,
        layout: { rows: new Map(), rowHeights: new Map(), merges: [], images: [], hyperlinks: [], rowBreaks: [], warnings: [] },
        row: 0,
        base: 0,
        followHeadings: true,
        listCounters: new Map(),
        bookmarks: new Map(),
        pendingAnchors: [],
        started: false,
        lastUsedRow: -1,
        pageBreak: false,
        warnedLimit: false,
        fonts: { body, code: { name: base.codeFonts[0] ?? 'Consolas', size: base.codeSize / 2, color: base.color } }
    };
    layoutBlocks(input.model.body, state);
    if (input.model.footnotes.length) {
        // 脚注は文末に「[番号] 本文」として並べる。本文は番号の1列右に揃え、見出しの段階に左右されないようにする。
        // 表の後などですでに空行があれば重ねない（見出しの前と同じ規則）。
        if (state.started) state.row = Math.max(state.row, state.lastUsedRow + 2);
        state.base = 1;
        state.followHeadings = false;
        input.model.footnotes.forEach((blocks, index) => {
            putCell(state, { row: state.row, column: 0 }, [{ text: `[${index + 1}]`, font: state.fonts.body }], { font: state.fonts.body });
            const startRow = state.row;
            layoutBlocks(blocks, state);
            // 本文が空の脚注でも、番号の行を確保する。
            if (state.row === startRow) state.row += 1;
        });
    }
    for (const { cell, anchor } of state.pendingAnchors) {
        const location = state.bookmarks.get(anchor);
        if (location) state.layout.hyperlinks.push({ ...cell, location });
    }
    return state.layout;
}

/**
 * 本文のフォントを、印刷CSSの計算済みの本文フォント・文字サイズ・文字色から作る。
 * 書き出し側の標準スタイルにも使い、Excelの列幅の単位（数字の幅）はこのフォントで決まる。
 * @param model - 中間モデル。
 * @returns 本文のフォント。フォント名が決まらなければCalibri（DOCXと同じ代替）。
 */
export function bodyFontOf(model: DocxModel): XlsxFont {
    return { name: model.base.fonts[0] ?? 'Calibri', size: model.base.bodySize / 2, color: model.base.color };
}

/**
 * ブロックの並びを順に割り当てる。
 * @param blocks - ブロック。
 * @param state - 割り当て中の状態。
 */
function layoutBlocks(blocks: readonly DocxBlock[], state: LayoutState): void {
    for (const block of blocks) {
        if (block.type === 'table') layoutTable(block, state);
        else if (block.type === 'toc') {
            if (block.title) layoutParagraph(block.title, state);
            for (const entry of block.entries) layoutParagraph(entry, state, (entry.tocLevel ?? 1) - 1);
        } else if (block.type === 'math') {
            // 数式はrasterMathで画像として抽出するため、ここへは来ない。来た場合も内容を黙って失わないよう警告する。
            state.layout.warnings.push('A math expression could not be placed in the spreadsheet.');
        } else layoutParagraph(block, state);
    }
}

/**
 * 次に書く行の前の改ページを確定する。
 * @param paragraph - 改ページの指示を持ち得る段落。
 * @param state - 割り当て中の状態。
 */
function takePageBreak(paragraph: { pageBreakBefore?: boolean }, state: LayoutState): void {
    if (paragraph.pageBreakBefore) state.pageBreak = true;
}

/**
 * 段落を割り当てる。見出し・リスト項目・コード・水平線・画像を含む段落を、それぞれの規則で列と行へ置く。
 * @param paragraph - 段落。
 * @param state - 割り当て中の状態。
 * @param extraIndent - 目次項目の段階による追加の字下げ（列数）。
 */
function layoutParagraph(paragraph: DocxParagraph, state: LayoutState, extraIndent = 0): void {
    takePageBreak(paragraph, state);
    const depth = paragraph.depth ?? 0;
    if (paragraph.heading) {
        // 見出しの前に空行を1行入れ、節の区切りを見やすくする。文書の先頭と改ページの直後には入れない。
        // 直前の表の後にすでに空行があれば、重ねて入れない。
        if (state.started && !state.pageBreak) state.row = Math.max(state.row, state.lastUsedRow + 2);
        const column = paragraph.heading - 1 + depth;
        const font = headingFont(paragraph.heading, state);
        const cell = { row: state.row, column };
        if (paragraph.bookmark) state.bookmarks.set(paragraph.bookmark, cell);
        writeLines(paragraph.inlines, cell.column, font, {}, state);
        // リスト・引用の中の見出しで基準の列を変えると、入れ子を抜けた後の本文までずれたままになるため、最上位の見出しだけで変える。
        if (state.followHeadings && !depth) state.base = paragraph.heading;
        return;
    }
    const column = state.base + depth + extraIndent;
    if (paragraph.numbering) {
        // 記号・番号は文章の1列左（親の本文と同じ列）に置く。項目の内容は同じ行から書く。
        beginRow(state);
        putCell(state, { row: state.row, column: Math.max(0, column - 1) },
            [{ text: listMarker(paragraph.numbering.list, paragraph.numbering.level, paragraph.numbering.format, paragraph.numbering.start, state), font: state.fonts.body }],
            { font: state.fonts.body });
        if (!paragraph.inlines.length) {
            state.row += 1;
            return;
        }
    }
    if (paragraph.style === 'code') {
        layoutCode(paragraph, column, state);
        return;
    }
    if (!paragraph.inlines.length && paragraph.bottomBorder) {
        // 水平線は、空の行の下罫線として本文幅いっぱいに引く。
        const right = Math.min(MAX_COLUMN, Math.max(column, state.input.pageColumns - 1));
        const side: XlsxBorderSide = { style: 'thin', color: paragraph.bottomBorder.color || RULE_COLOR };
        beginRow(state);
        for (let current = column; current <= right; current += 1) {
            putCell(state, { row: state.row, column: current }, [], { font: state.fonts.body, border: { bottom: side } });
        }
        state.row += 1;
        return;
    }
    const style: Partial<XlsxCellStyle> = paragraph.leftBorder
        ? { border: { left: { style: paragraph.leftBorder.width >= 3 ? 'medium' : 'thin', color: paragraph.leftBorder.color } } }
        : {};
    writeLines(paragraph.inlines, column, state.fonts.body, style, state);
}

/**
 * 見出しのフォントを、見出しの段階ごとの計算済みの文字サイズと色から作る。
 * @param level - 見出しの段階（1〜6）。
 * @param state - 割り当て中の状態。
 * @returns 太字のフォント。
 */
function headingFont(level: number, state: LayoutState): XlsxFont {
    const base = state.input.model.base;
    const tag = `h${level}`;
    return {
        ...state.fonts.body,
        size: (base.headingSizes[tag] ?? base.bodySize) / 2,
        color: base.headingColors[tag] ?? base.color,
        bold: true
    };
}

/**
 * 新しい行を書き始める前に、保留中の改ページを確定する。
 * @param state - 割り当て中の状態。
 */
function beginRow(state: LayoutState): void {
    if (state.pageBreak) {
        if (state.row > 0) state.layout.rowBreaks.push(state.row);
        state.pageBreak = false;
    }
    state.started = true;
}

/**
 * 段落の行内要素を、明示的な改行ごとに1行ずつ書く。画像は文字の行の後に、同じ列から縦に並べる。
 * 文章の途中の画像で文を分断しないよう、文字は1つにまとめ、画像はその下へ置く。
 * @param inlines - 行内要素。
 * @param column - 書き始める列。
 * @param font - 段落の既定のフォント。
 * @param style - 段落のセルに付ける書式（引用の縦線など）。
 * @param state - 割り当て中の状態。
 */
function writeLines(inlines: readonly DocxInline[], column: number, font: XlsxFont, style: Partial<XlsxCellStyle>, state: LayoutState): void {
    const { lines, links, images } = collectInlines(inlines, font, state);
    lines.forEach((line, index) => {
        beginRow(state);
        const cell = { row: state.row, column };
        const written = putCell(state, cell, line, { ...style, font });
        const link = links[index];
        if (written && link) addLink(cell, link, state);
        const height = rowHeightFor(line, font);
        if (written && height > (state.layout.rowHeights.get(state.row) ?? ROW_HEIGHT_PT)) state.layout.rowHeights.set(state.row, height);
        state.row += 1;
    });
    for (const image of images) placeImage(image, column, state);
}

/**
 * 文字の大きさに合う行の高さを求める。方眼の高さより大きい文字（h1・h2など）の行だけを高くする。
 * @param runs - 行の文字列。
 * @param font - 段落の既定のフォント。
 * @returns 行の高さ（pt）。
 */
function rowHeightFor(runs: readonly XlsxRun[], font: XlsxFont): number {
    // 引数へ展開すると、区切りの多い行でエンジンの引数の上限を超えるため、順に比べる。
    const size = runs.reduce((largest, run) => Math.max(largest, run.font.size), font.size);
    return Math.max(ROW_HEIGHT_PT, Math.ceil(size * 1.5));
}

/**
 * 段落内の画像を、現在の行から列に固定して置き、画像の高さ分の行を進める。
 * 取得できなかった画像は代替テキストの行にする。
 * @param image - `DocxModel.images`の添字。
 * @param column - 置く列。
 * @param state - 割り当て中の状態。
 */
function placeImage(image: number, column: number, state: LayoutState): void {
    const info = state.input.model.images[image];
    beginRow(state);
    if (!info || !state.input.available[image]) {
        const alt = info?.alt ?? '';
        if (alt) putCell(state, { row: state.row, column }, [{ text: `[${alt}]`, font: state.fonts.body }], { font: state.fonts.body });
        state.row += 1;
        return;
    }
    if (withinLimits(state, { row: state.row, column })) state.layout.images.push(imagePlacement(image, info, state.row, column, 0, 0));
    state.row += Math.max(1, Math.ceil(info.height / ROW_HEIGHT_PX));
    state.lastUsedRow = Math.max(state.lastUsedRow, state.row - 1);
}

/**
 * 画像の配置を作る。
 * @param image - 画像の添字。
 * @param info - 画像の寸法と代替テキスト。
 * @param row - 左上の行。
 * @param column - 左上の列。
 * @param rowOffsetPx - 行の上端からのずれ。
 * @param columnOffsetPx - 列の左端からのずれ。
 * @returns 画像の配置。
 */
function imagePlacement(image: number, info: DocxImage, row: number, column: number, rowOffsetPx: number, columnOffsetPx: number): XlsxImagePlacement {
    return { image, row, column, rowOffsetPx, columnOffsetPx, widthPx: Math.max(1, Math.round(info.width)), heightPx: Math.max(1, Math.round(info.height)), alt: info.alt };
}

/** 行内要素を集めた結果。 */
interface CollectedInlines {
    /** 明示的な改行で分けた行。各行は書式ごとの文字列。空の行も保つ。 */
    lines: XlsxRun[][];
    /**
     * 行ごとの最初のリンク先（linesと同じ添字、リンクのない行はundefined）。
     * Excelのハイパーリンクはセルに1つだけのため、リンクを含む行のセルにだけ付ける。
     */
    links: Array<{ href: string } | { anchor: string } | undefined>;
    /** 段落内の画像の添字（出現順）。 */
    images: number[];
    /** 段落の最初のリンク先。表のセル（1つのセルに複数行をまとめる）に使う。 */
    link?: { href: string } | { anchor: string };
}

/**
 * 行内要素を行・画像・リンクへ分ける。
 * 同じ行の2つ目以降の別のリンク先はセルに付けられないため、警告する（文字と書式は残る）。
 * @param inlines - 行内要素。
 * @param font - 段落の既定のフォント。
 * @param state - 割り当て中の状態。
 * @returns 行・画像・リンク。
 */
function collectInlines(inlines: readonly DocxInline[], font: XlsxFont, state: LayoutState): CollectedInlines {
    const lines: XlsxRun[][] = [[]];
    const links: CollectedInlines['links'] = [undefined];
    const images: number[] = [];
    let link: CollectedInlines['link'];
    let extraLinks = false;
    for (const inline of inlines) {
        const line = lines[lines.length - 1];
        if (inline.type === 'break') {
            lines.push([]);
            links.push(undefined);
        } else if (inline.type === 'image') images.push(inline.id);
        else if (inline.type === 'footnote') appendRun(line, `[${inline.id + 1}]`, font);
        else if (inline.type === 'math') state.layout.warnings.push('A math expression could not be placed in the spreadsheet.');
        else {
            appendRun(line, inline.text, applyRunStyle(font, inline.style));
            if (inline.link) {
                link ??= inline.link;
                const lineLink = links[links.length - 1];
                if (!lineLink) links[links.length - 1] = inline.link;
                else if (JSON.stringify(lineLink) !== JSON.stringify(inline.link)) extraLinks = true;
            }
        }
    }
    if (extraLinks) state.layout.warnings.push('A line has more than one link; only the first link was kept because an Excel cell holds one hyperlink.');
    // 画像だけの段落では文字の行を作らない（末尾の改行による空行も除く）。
    while (lines.length && !lines[lines.length - 1].length && (lines.length > 1 || images.length)) {
        lines.pop();
        links.pop();
    }
    return { lines, links, images, link };
}

/**
 * 文字列を行へ追加する。直前と同じ書式なら1つにまとめ、リッチテキストの区切りを減らす。
 * @param line - 追加先の行。
 * @param text - 文字列。
 * @param font - 書式。
 */
function appendRun(line: XlsxRun[], text: string, font: XlsxFont): void {
    if (!text) return;
    const last = line[line.length - 1];
    if (last && sameFont(last.font, font)) last.text += text;
    else line.push({ text, font });
}

/**
 * 2つのフォントが同じか判定する。
 * @param left - 比べるフォント。
 * @param right - 比べるフォント。
 * @returns すべての項目が同じならtrue。
 */
export function sameFont(left: XlsxFont, right: XlsxFont): boolean {
    return left.name === right.name && left.size === right.size && left.color === right.color && !left.bold === !right.bold
        && !left.italic === !right.italic && !left.underline === !right.underline && !left.strike === !right.strike
        && left.vertAlign === right.vertAlign;
}

/**
 * 段落の既定のフォントへ、文字列の書式を重ねる。インライン要素の背景色はExcelでは文字列の一部に付けられないため写さない。
 * @param font - 段落の既定のフォント。
 * @param style - 文字列の書式。
 * @returns 文字列のフォント。
 */
function applyRunStyle(font: XlsxFont, style: DocxRunStyle): XlsxFont {
    const result: XlsxFont = { ...font };
    if (style.fonts?.length) result.name = style.fonts[0];
    if (style.size) result.size = style.size / 2;
    if (style.color) result.color = style.color;
    if (style.bold) result.bold = true;
    if (style.italic) result.italic = true;
    if (style.underline) result.underline = true;
    if (style.strike) result.strike = true;
    if (style.vertAlign) result.vertAlign = style.vertAlign;
    return result;
}

/**
 * セルへハイパーリンクを付ける。文書内リンクは割り当てが終わってから見出しのセルへ解決する。
 * @param cell - リンクを付けるセル。
 * @param link - リンク先。
 * @param state - 割り当て中の状態。
 */
function addLink(cell: XlsxCellRef, link: { href: string } | { anchor: string }, state: LayoutState): void {
    if ('href' in link) state.layout.hyperlinks.push({ ...cell, href: link.href });
    else state.pendingAnchors.push({ cell, anchor: link.anchor });
}

/**
 * 位置がExcelの上限（MAX_COLUMN・MAX_ROW）の内側か確かめる。外側なら警告を1回だけ出す。
 * @param state - 割り当て中の状態。
 * @param cell - 位置。
 * @returns 内側ならtrue。
 */
function withinLimits(state: LayoutState, cell: XlsxCellRef): boolean {
    if (cell.column <= MAX_COLUMN && cell.row <= MAX_ROW) return true;
    if (!state.warnedLimit) {
        state.layout.warnings.push(BEYOND_LIMIT_WARNING);
        state.warnedLimit = true;
    }
    return false;
}

/**
 * セルを書く。1つのセルに入らない長さの文字列は切り詰めて警告する。Excelの上限の外側には書かず警告する。
 * @param state - 割り当て中の状態。
 * @param cell - 位置。
 * @param runs - 文字列。
 * @param style - 書式。
 * @returns 書いたならtrue（上限の外側ならfalse）。
 */
function putCell(state: LayoutState, cell: XlsxCellRef, runs: XlsxRun[], style: XlsxCellStyle): boolean {
    if (!withinLimits(state, cell)) return false;
    let remaining = MAX_CELL_TEXT;
    const kept: XlsxRun[] = [];
    for (const run of runs) {
        if (remaining <= 0) break;
        const text = Array.from(run.text);
        if (text.length > remaining) state.layout.warnings.push(`A cell text longer than ${MAX_CELL_TEXT} characters was truncated.`);
        kept.push({ ...run, text: text.slice(0, remaining).join('') });
        remaining -= Math.min(remaining, text.length);
    }
    let row = state.layout.rows.get(cell.row);
    if (!row) {
        row = new Map();
        state.layout.rows.set(cell.row, row);
    }
    row.set(cell.column, { runs: kept, style });
    state.started = true;
    state.lastUsedRow = Math.max(state.lastUsedRow, cell.row);
    return true;
}

/**
 * 箇条書きの記号、または番号付きリストの番号を作る。番号はリストごとに数え、開始番号から振る。
 * @param list - リストの番号。
 * @param level - 入れ子の深さ（0始まり）。
 * @param format - 番号の形式。
 * @param start - 開始番号。
 * @param state - 割り当て中の状態。
 * @returns 記号・番号。
 */
function listMarker(list: number, level: number, format: DocxListFormat, start: number, state: LayoutState): string {
    if (format === 'bullet' || format === 'none') return BULLETS[level % BULLETS.length];
    const value = state.listCounters.get(list) ?? start;
    state.listCounters.set(list, value + 1);
    switch (format) {
        case 'lowerLetter': return `${letters(value).toLowerCase()}.`;
        case 'upperLetter': return `${letters(value)}.`;
        case 'lowerRoman': return `${roman(value).toLowerCase()}.`;
        case 'upperRoman': return `${roman(value)}.`;
        default: return `${value}.`;
    }
}

/**
 * 番号をA, B, …, Z, AA, …の形にする。
 * @param value - 1以上の番号。0以下は数字のまま返す。
 * @returns 英字の番号。
 */
function letters(value: number): string {
    if (value < 1) return String(value);
    let result = '';
    for (let current = value; current > 0; current = Math.floor((current - 1) / 26)) result = String.fromCharCode(65 + (current - 1) % 26) + result;
    return result;
}

/**
 * 番号をローマ数字（大文字）にする。
 * @param value - 1〜3999の番号。範囲外は数字のまま返す。
 * @returns ローマ数字。
 */
function roman(value: number): string {
    if (value < 1 || value > 3999) return String(value);
    const table: Array<[number, string]> = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
    let result = '';
    let rest = value;
    for (const [amount, symbol] of table) {
        while (rest >= amount) {
            result += symbol;
            rest -= amount;
        }
    }
    return result;
}

/**
 * コードブロックを、元の改行ごとに1行ずつ書く。行頭の空白は列に変えず文字のまま残す（コードの字下げは内容の一部のため）。
 * 背景色は、本文幅まで各行のセルに付けてブロックの形を示す。本文幅より長い行は、段落と同じく右の空のセルへはみ出して
 * 表示する（背景を最も長い行の幅まで広げると、1行だけ長いコードで「列数×行数」の書式だけのセルが作られ、
 * 出力の大きさと処理時間が爆発的に増えるため）。
 * @param paragraph - コード段落。
 * @param column - 書き始める列。
 * @param state - 割り当て中の状態。
 */
function layoutCode(paragraph: DocxParagraph, column: number, state: LayoutState): void {
    const font = state.fonts.code;
    const { lines } = collectInlines(paragraph.inlines, font, state);
    const right = Math.min(MAX_COLUMN, state.input.pageColumns - 1);
    const style: XlsxCellStyle = { font, fill: paragraph.shading };
    for (const line of lines) {
        beginRow(state);
        putCell(state, { row: state.row, column }, line, style);
        if (paragraph.shading) for (let current = column + 1; current <= right; current += 1) putCell(state, { row: state.row, column: current }, [], style);
        state.row += 1;
    }
}

/**
 * 文字列の表示幅を半角文字の数で求める。全角・CJK・絵文字（BMP外）を2、結合文字を0、それ以外を1と数える。
 * フォントによる差は列のマス数に余裕を持たせて吸収する。
 * @param text - 文字列。改行を含まないこと。
 * @returns 半角文字の数。
 */
export function textUnits(text: string): number {
    let units = 0;
    for (const character of text) {
        const code = character.codePointAt(0)!;
        if (/\p{Mn}|\p{Me}|\p{Cf}/u.test(character)) continue;
        const wide = code > 0xFFFF
            || (code >= 0x1100 && code <= 0x115F) || (code >= 0x2E80 && code <= 0x303E) || (code >= 0x3041 && code <= 0x33FF)
            || (code >= 0x3400 && code <= 0x4DBF) || (code >= 0x4E00 && code <= 0x9FFF) || (code >= 0xA000 && code <= 0xA4CF)
            || (code >= 0xAC00 && code <= 0xD7A3) || (code >= 0xF900 && code <= 0xFAFF) || (code >= 0xFE30 && code <= 0xFE4F)
            || (code >= 0xFF00 && code <= 0xFF60) || (code >= 0xFFE0 && code <= 0xFFE6);
        units += wide ? 2 : 1;
    }
    return units;
}

/** 表のセルの内容を、セル内の行と画像へまとめたもの。 */
interface TableCellContent {
    /** セル内の行。複数の段落・改行・リスト項目は行を分ける。 */
    lines: XlsxRun[][];
    /** セル内の画像（出現順）。文字の行の下へ縦に並べる。 */
    images: number[];
    /** 最初のリンク先。 */
    link?: { href: string } | { anchor: string };
    /** 横位置。セルの最初の段落の文字揃え。 */
    horizontal?: 'center' | 'right';
}

/**
 * 表を割り当てる。表の1行をExcelの1行にし、表の各列は内容の幅から求めたマス数のセルを結合して表す。
 * 罫線は結合範囲のすべてのセルに付ける（結合の内側の線は表示されない）。
 * @param table - 表。
 * @param state - 割り当て中の状態。
 */
function layoutTable(table: DocxTable, state: LayoutState): void {
    const startColumn = state.base + (table.depth ?? 0);
    const contents = table.rows.map((row) => row.cells.map((cell) => cellContent(cell.blocks, state)));
    const spans = fitSpans(tableColumnSpans(table, contents, state), MAX_COLUMN - startColumn + 1, state);
    // 表の列ごとの開始位置（累積和）。列の多い表でも線形の時間で作る。
    const offsets = [0];
    for (const span of spans) offsets.push(offsets[offsets.length - 1] + span);
    const border: XlsxBorderSide = { style: 'thin', color: TABLE_BORDER_COLOR };
    const firstRow = state.row;
    beginRow(state);
    table.rows.forEach((row, rowIndex) => {
        const sheetRow = firstRow + rowIndex;
        let height = ROW_HEIGHT_PX;
        let tableColumn = 0;
        row.cells.forEach((cell, cellIndex) => {
            const left = startColumn + offsets[tableColumn];
            // 列の数が上限を超える表では、右端を上限で打ち切る。上限より右から始まるセルは、次のwithinLimitsで警告して飛ばす。
            const right = Math.min(MAX_COLUMN, startColumn + offsets[Math.min(spans.length, tableColumn + cell.colSpan)] - 1);
            tableColumn += cell.colSpan;
            if (cell.vMerge === 'continue') return;
            if (!withinLimits(state, { row: sheetRow, column: left })) return;
            const content = contents[rowIndex][cellIndex];
            let bottom = sheetRow;
            if (cell.vMerge === 'restart') {
                // 下へ続く結合セル（vMerge: continue）の数だけ、結合範囲を下へ広げる。下端は行の上限を超えない。
                for (let next = rowIndex + 1; next < table.rows.length; next += 1) {
                    if (!continuesBelow(table, next, tableColumn - cell.colSpan)) break;
                    bottom += 1;
                }
                bottom = Math.min(bottom, MAX_ROW);
            }
            const font = { ...state.fonts.body, bold: row.header || undefined };
            const style: XlsxCellStyle = {
                font,
                fill: cell.shading,
                border: { left: border, right: border, top: border, bottom: border },
                horizontal: content.horizontal,
                vertical: cell.vAlign ?? 'top',
                wrap: content.lines.length > 1 || undefined
            };
            for (let current = sheetRow; current <= bottom; current += 1) {
                for (let column = left; column <= right; column += 1) putCell(state, { row: current, column }, [], style);
            }
            const runs = joinLines(content.lines);
            putCell(state, { row: sheetRow, column: left }, runs, style);
            if (content.link) addLink({ row: sheetRow, column: left }, content.link, state);
            if (right > left || bottom > sheetRow) state.layout.merges.push({ top: sheetRow, left, bottom, right });
            const textHeight = Math.max(1, content.lines.length) * ROW_HEIGHT_PX;
            let imageOffset = content.lines.length ? textHeight : CELL_IMAGE_INSET_PX;
            for (const image of content.images) {
                const info = state.input.model.images[image];
                if (!info || !state.input.available[image]) continue;
                state.layout.images.push(imagePlacement(image, info, sheetRow, left, imageOffset, CELL_IMAGE_INSET_PX));
                imageOffset += Math.ceil(info.height) + CELL_IMAGE_INSET_PX;
            }
            // 結合の起点の行だけで高さを確保する（縦に結合したセルは最初の行に内容を置く）。
            height = Math.max(height, textHeight, imageOffset);
        });
        // 行の高さは方眼の整数倍に切り上げ、表の下の行の位置が方眼からずれないようにする。
        const rows = Math.ceil(height / ROW_HEIGHT_PX - 1e-9);
        if (rows > 1 && sheetRow <= MAX_ROW) state.layout.rowHeights.set(sheetRow, rows * ROW_HEIGHT_PT);
    });
    // 表の後に空行を1行入れ、次の段落と分ける。
    state.row = firstRow + table.rows.length + 1;
}

/**
 * 表の列のマス数の合計が、表の開始列から右に使える列数に収まるよう比例して詰める（各列は1マス以上）。
 * 詰めた場合は文字がセルに収まらない可能性があるため警告する。列の数自体が使える列数を超える分は、
 * layoutTableが上限の外側として飛ばして警告する。列の数に比例する時間で終える（列ごとに最大値を探し直さない）。
 * @param spans - 表の列ごとのマス数。
 * @param available - 使える列数。
 * @param state - 割り当て中の状態。
 * @returns 詰めたマス数。
 */
function fitSpans(spans: number[], available: number, state: LayoutState): number[] {
    const total = spans.reduce((sum, span) => sum + span, 0);
    if (total <= available) return spans;
    state.layout.warnings.push('A table is wider than the Excel limit of 16384 columns; its columns were narrowed.');
    const fitted = spans.map((span) => Math.max(1, Math.floor(span * available / total)));
    // 1マスへ切り上げた分だけ合計が超えることがあるため、広い列から順に1マスを残して減らす。
    let excess = fitted.reduce((sum, span) => sum + span, 0) - available;
    const widestFirst = fitted.map((_, index) => index).sort((left, right) => fitted[right] - fitted[left]);
    for (const index of widestFirst) {
        if (excess <= 0) break;
        const take = Math.min(excess, fitted[index] - 1);
        fitted[index] -= take;
        excess -= take;
    }
    return fitted;
}

/**
 * 表の行`rowIndex`の、列`tableColumn`から始まるセルが、上のセルから続く結合（vMerge: continue）か判定する。
 * @param table - 表。
 * @param rowIndex - 調べる行。
 * @param tableColumn - 表の列番号。
 * @returns 続く結合セルならtrue。
 */
function continuesBelow(table: DocxTable, rowIndex: number, tableColumn: number): boolean {
    let column = 0;
    for (const cell of table.rows[rowIndex].cells) {
        if (column === tableColumn) return cell.vMerge === 'continue';
        column += cell.colSpan;
        if (column > tableColumn) return false;
    }
    return false;
}

/**
 * 表の各列が使うマス数を、その列のセルの文字幅・画像の幅から求める。複数の列にまたがるセルが収まらない場合は、
 * またがる最後の列を広げる。
 * @param table - 表。
 * @param contents - セルの内容（table.rowsと同じ並び）。
 * @param state - 割り当て中の状態。
 * @returns 表の列ごとのマス数。
 */
function tableColumnSpans(table: DocxTable, contents: TableCellContent[][], state: LayoutState): number[] {
    const spans = table.columns.map(() => MIN_TABLE_COLUMN_SPAN);
    const wide: Array<{ from: number; count: number; need: number }> = [];
    table.rows.forEach((row, rowIndex) => {
        let column = 0;
        row.cells.forEach((cell, cellIndex) => {
            const need = cell.vMerge === 'continue' ? 0 : columnsFor(contents[rowIndex][cellIndex], state);
            if (cell.colSpan <= 1) spans[column] = Math.max(spans[column] ?? MIN_TABLE_COLUMN_SPAN, need);
            else wide.push({ from: column, count: cell.colSpan, need });
            column += cell.colSpan;
        });
    });
    for (const { from, count, need } of wide) {
        const last = Math.min(spans.length, from + count) - 1;
        const current = spans.slice(from, last + 1).reduce((sum, value) => sum + value, 0);
        if (current < need) spans[last] += need - current;
    }
    return spans;
}

/**
 * セルの内容に必要なマス数を求める。文字は本文の文字サイズとの比で幅を補正し、太字は1割広く見積もる。
 * @param content - セルの内容。
 * @param state - 割り当て中の状態。
 * @returns マス数。
 */
function columnsFor(content: TableCellContent, state: LayoutState): number {
    const bodySize = state.fonts.body.size;
    let units = 0;
    for (const line of content.lines) {
        let lineUnits = 0;
        for (const run of line) lineUnits += textUnits(run.text) * (run.font.size / bodySize) * (run.font.bold ? 1.1 : 1);
        units = Math.max(units, lineUnits);
    }
    let columns = Math.ceil((units + CELL_PADDING_UNITS) / UNITS_PER_COLUMN);
    for (const image of content.images) {
        const info = state.input.model.images[image];
        if (info && state.input.available[image]) columns = Math.max(columns, Math.ceil((info.width + CELL_IMAGE_INSET_PX * 2) / IMAGE_COLUMN_PX));
    }
    return Math.max(MIN_TABLE_COLUMN_SPAN, columns);
}

/**
 * 表のセルの中のブロックを、セル内の行へまとめる。セルの中では列で字下げできないため、
 * リストは記号を付けて行を分け、入れ子の深さは全角空白で表す。入れ子の表は各セルを「 | 」でつないだ行にする。
 * @param blocks - セルの中のブロック。
 * @param state - 割り当て中の状態。
 * @returns セルの内容。
 */
function cellContent(blocks: readonly DocxBlock[], state: LayoutState): TableCellContent {
    const content: TableCellContent = { lines: [], images: [] };
    let first = true;
    /** 段落をセル内の行へ加える。 */
    const addParagraph = (paragraph: DocxParagraph): void => {
        const font = paragraph.style === 'code' ? state.fonts.code : state.fonts.body;
        const collected = collectInlines(paragraph.inlines, font, state);
        if (first) {
            content.horizontal = paragraph.align === 'center' ? 'center' : paragraph.align === 'right' ? 'right' : undefined;
            first = false;
        }
        content.link ??= collected.link;
        // セルのハイパーリンクは1つだけのため、セルの中の別のリンク先（別の行・段落のものを含む）は付けられないことを警告する。
        if (collected.links.some((link) => link && JSON.stringify(link) !== JSON.stringify(content.link))) {
            state.layout.warnings.push('A table cell has more than one link; only the first link was kept because an Excel cell holds one hyperlink.');
        }
        const prefix = paragraph.numbering
            ? '　'.repeat(Math.max(0, (paragraph.depth ?? 1) - 1))
            + listMarker(paragraph.numbering.list, paragraph.numbering.level, paragraph.numbering.format, paragraph.numbering.start, state) + ' '
            : '';
        collected.lines.forEach((line, index) => {
            if (!line.length && !prefix && collected.images.length) return;
            content.lines.push(index === 0 && prefix ? [{ text: prefix, font: state.fonts.body }, ...line] : line);
        });
        content.images.push(...collected.images);
    };
    for (const block of blocks) {
        if (block.type === 'paragraph') addParagraph(block);
        else if (block.type === 'table') {
            state.layout.warnings.push('A table inside a table cell was flattened into text lines.');
            for (const row of block.rows) {
                const texts = row.cells.map((cell) => cellContent(cell.blocks, state).lines.map((line) => line.map((run) => run.text).join('')).join(' '));
                content.lines.push([{ text: texts.join(' | '), font: state.fonts.body }]);
            }
        } else if (block.type === 'toc') {
            for (const entry of block.entries) addParagraph(entry);
        } else state.layout.warnings.push('A math expression could not be placed in the spreadsheet.');
    }
    // 空の段落だけのセル（空のセル）は行を持たない。
    content.lines = content.lines.filter((line, index, all) => line.length || index < all.length - 1);
    if (content.lines.length === 1 && !content.lines[0].length) content.lines = [];
    return content;
}

/**
 * セル内の行を、改行文字でつないだ1つの文字列の並びにする。
 * @param lines - セル内の行。
 * @returns 改行を含む文字列の並び。
 */
function joinLines(lines: readonly XlsxRun[][]): XlsxRun[] {
    const result: XlsxRun[] = [];
    lines.forEach((line, index) => {
        if (index > 0) {
            const last = result[result.length - 1];
            if (last) last.text += '\n';
            else if (line[0]) line = [{ ...line[0], text: '\n' + line[0].text }, ...line.slice(1)];
        }
        for (const run of line) appendRun(result, run.text, run.font);
    });
    return result;
}
