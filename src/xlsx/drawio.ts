/**
 * @fileoverview draw.ioの図（drawioSource.tsで読んだセル）を、Excel・Wordの図形で描ける中間表現へ変換する。実行境界: Node（CLI）。
 * 標準図形・コネクタはExcelとWordで同じDrawingMLのため、中間表現もXLSXとDOCXで共有する。
 *
 * 入力はSVGの文字列、出力は図形（標準図形・フリーフォーム・文字枠）と線（直線・折れ線・曲線、矢印付き）の並びで、
 * 座標はdraw.ioのモデル座標（CSSピクセル相当）のまま持つ。DrawingMLへの書き出しは drawioXml.ts（Wordは src/docx/drawioXml.ts）が行う。
 *
 * 変換の規則:
 * - 頂点は、draw.ioの図形名を最も近いExcelの標準図形へ対応付ける。`shape=stencil(...)`（図形の輪郭を埋め込んだ独自の形）は
 *   輪郭をそのままフリーフォームにする。対応のない図形は同じ塗り・線の四角形にして警告する（図全体は止めない）。
 * - 辺は、端点のセル・接続位置（exitX/entryXなど）・経由点から経路を求める。draw.ioの自動の経路（直交など）は近似する。
 * - ラベルは図形の中の文字にする。HTMLのラベルは文字だけを残す（太字などの部分的な書式は失われる）。
 * - 描く順（重なり）はモデルの文書の順。
 *
 * 不変条件: ファイル・ネットワークを読まない。図が壊れている場合は例外にし、呼び出し側が画像へ戻す。
 */
import { decodeHTML } from 'entities';
import type { DocxImage } from '../docx/model';
import {
    createInflateBudget, inflateDrawioText, parseXml, readDrawioSource, svgTextFromDataUrl,
    type DrawioCell, type DrawioPage, type DrawioPoint, type InflateBudget, type XmlElement
} from './drawioSource';

/** モデル座標の矩形。 */
export interface DrawioRect {
    /** 左端（モデル座標）。 */
    x: number;
    /** 上端（モデル座標）。 */
    y: number;
    /** 幅（0以上）。 */
    width: number;
    /** 高さ（0以上）。 */
    height: number;
}

/** 塗りと線。色は`RRGGBB`、undefinedは描かない。 */
export interface DrawioPaint {
    /** 塗りの色（`RRGGBB`）。undefinedなら塗らない。 */
    fill?: string;
    /** 塗りの不透明度（0〜1）。 */
    fillAlpha: number;
    /** 線の色（`RRGGBB`）。undefinedなら線を引かない。 */
    stroke?: string;
    /** 線の不透明度（0〜1）。 */
    strokeAlpha: number;
    /** 線の太さ（モデル座標）。 */
    strokeWidth: number;
    /** 破線。 */
    dashed: boolean;
    /**
     * 破線の線と間隔の長さ（線の太さに対する倍率、線・間隔・線・間隔…の順で偶数個）。スタイルのdashPatternから求める。
     * undefinedなら既定の破線（Excelのdash）。
     */
    dash?: number[];
}

/** HTMLのラベルの、書式が同じ文字の並び（ラン）。省略した書式はラベル全体の書式（DrawioText）に従う。 */
export interface DrawioRun {
    /** 文字（実体参照を戻した後の文字列）。 */
    text: string;
    /** 太字の要素（b・strong、font-weightがboldまたは600以上のspan）の中か。 */
    bold?: boolean;
    /** 斜体の要素（i・em）の中か。 */
    italic?: boolean;
    /** 文字色の要素（fontのcolor、spanのcolor）の色（`RRGGBB`）。 */
    color?: string;
}

/** 図形の文字。 */
export interface DrawioText {
    /** 段落（改行で分けた行）。文字の大きさの見積もりと、runsがない場合の書き出しに使う。 */
    lines: string[];
    /**
     * 行ごとのラン（linesと同じ行数で、各行のランの文字をつなぐとlinesの行になる）。HTMLのラベルの一部にだけ太字・斜体・色がある場合に持つ。
     * どのランにも書式がなければundefined（行の文字列をラベル全体の書式で書く）。
     */
    runs?: DrawioRun[][];
    /** 文字サイズ（モデル座標のピクセル）。 */
    fontSize: number;
    /** フォント名。undefinedは本文のフォント（draw.ioの既定のHelveticaや総称名を含む）。 */
    fontFamily?: string;
    /** 文字色（`RRGGBB`）。 */
    color: string;
    /** 太字。 */
    bold: boolean;
    /** 斜体。 */
    italic: boolean;
    /** 下線。 */
    underline: boolean;
    /** 取り消し線。 */
    strike: boolean;
    /** 横の揃え。 */
    align: 'l' | 'ctr' | 'r';
    /** 縦の揃え。 */
    anchor: 't' | 'ctr' | 'b';
    /** 枠の幅で折り返すか。 */
    wrap: boolean;
    /** 枠と文字の間隔（モデル座標）。 */
    insets: { left: number; top: number; right: number; bottom: number };
    /** 縦書き（左へ90度回した文字）。横向きのスイムレーンの見出しに使う。 */
    vertical?: boolean;
}

/** 経路の命令（モデル座標、またはフリーフォームの輪郭の座標）。 */
export type DrawioPathCommand =
    | { type: 'M' | 'L'; x: number; y: number }
    | { type: 'Q'; x1: number; y1: number; x: number; y: number }
    | { type: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
    | { type: 'Z' };

/** フリーフォームの1つの経路。 */
export interface DrawioSubpath {
    /** 経路の命令（座標はDrawioGeometryKindのcustomの空間）。 */
    commands: DrawioPathCommand[];
    /** 塗るか。 */
    fill: boolean;
    /** 線を引くか。 */
    stroke: boolean;
}

/** 図形の形。標準図形の名前と調整値、またはフリーフォームの輪郭。 */
export type DrawioGeometryKind =
    | { type: 'preset'; name: string; adjust?: Record<string, number> }
    /** 輪郭の座標は0〜width・0〜heightの空間で、図形の枠へ伸縮して描く。 */
    | { type: 'custom'; width: number; height: number; paths: DrawioSubpath[] };

/** 図形（頂点・ラベルの文字枠）。 */
export interface DrawioShape {
    /** 要素の種類の判別子。 */
    type: 'shape';
    /** 接続先として参照されるセルのID。ラベルの文字枠や、同じセルの2つ目以降の図形にはない。 */
    cellId?: string;
    /** 回転前の枠（モデル座標）。 */
    box: DrawioRect;
    /** 枠の中心を軸にした時計回りの回転（度）。 */
    rotation: number;
    /** 形（標準図形またはフリーフォーム）。 */
    geometry: DrawioGeometryKind;
    /** 塗りと線。 */
    paint: DrawioPaint;
    /** 図形の中の文字。undefinedなら文字なし。 */
    text?: DrawioText;
    /** 文字だけの枠（Excelのテキストボックス）か。 */
    textBox?: boolean;
}

/** 線の端の矢印。Excelの線の端の種類と大きさ。 */
export interface DrawioArrow {
    /** 矢印の形（headEnd・tailEndのtype）。 */
    type: 'triangle' | 'arrow' | 'oval' | 'diamond';
    /** 矢印の幅と長さ（w・len）。 */
    size: 'sm' | 'med' | 'lg';
}

/** 線の端の接続（Excelのコネクタの接続先）。 */
export interface DrawioConnection {
    /** 接続先のセルのID。 */
    cellId: string;
    /** 接続先の図形の接続点の番号（四角形・ひし形: 0上・1左・2下・3右）。 */
    site: number;
}

/** 線（辺）。 */
export interface DrawioLine {
    /** 要素の種類の判別子。 */
    type: 'line';
    /** 経路の点（モデル座標）。2点以上。 */
    points: DrawioPoint[];
    /** 点を通る滑らかな曲線にするか。 */
    curved: boolean;
    /** 線の色・太さ・破線（塗りは使わない）。 */
    paint: DrawioPaint;
    /** 始点の矢印。undefinedなら矢印なし。 */
    startArrow?: DrawioArrow;
    /** 終点の矢印。undefinedなら矢印なし。 */
    endArrow?: DrawioArrow;
    /**
     * 始点の接続。始点が接続先の図形（回転していない四角形・角丸四角形・ひし形）の接続点（四角形の辺の中点、ひし形の頂点）から
     * SITE_TOLERANCE以内にあり、線が直線か、connector（Excelのコネクタの形）を持つ場合だけ。
     * connectorを持つ線は、左右の接続点（1・3）の場合だけ（両端が横向きに出入りするため）。
     */
    start?: DrawioConnection;
    /** 終点の接続。条件は始点と同じ。 */
    end?: DrawioConnection;
    /**
     * 3点以上の経路を、接続できるExcelのコネクタ（Z字の折れ線・S字の曲線）で書く場合の形。経路が横に長い枠のZ字・単調なS字で
     * 両端が横向きに出入りし、少なくとも一方の端が接続できる場合だけ持つ（connectorOfを参照）。ない場合、3点以上の経路は
     * 接続のないフリーフォームになる。
     */
    connector?: DrawioConnectorShape;
}

/** 3点以上の経路を表すExcelのコネクタの形（DrawingMLの標準図形のコネクタ）。 */
export interface DrawioConnectorShape {
    /**
     * 標準図形の名前。bentConnector3（Z字の折れ線）・curvedConnector3（S字の曲線）。反転の前は、枠の左上から右向きに出て
     * 右下に右向きで着く。回転とL字の標準図形は使わない（LibreOffice Calcが形どおりに描かないため。connectorOfを参照）。
     */
    preset: 'bentConnector3' | 'curvedConnector3';
    /** 左右の反転。 */
    flipH: boolean;
    /** 上下の反転。 */
    flipV: boolean;
    /** 枠（モデル座標）。 */
    box: DrawioRect;
    /** 中央の区間の位置（adj1、始点から終点までの横の割合×100000）。曲線は50000、折れ線は50000に近い値（MIDDLE_TOLERANCEの範囲）。 */
    adjust: number;
}

/** 1つのセルを構成する複数の図形のまとまり（stencilの色ごとの輪郭など）。Excelではこのまとまりだけを小さなグループにする。 */
export interface DrawioGroup {
    /** 要素の種類の判別子。 */
    type: 'group';
    /** まとまりの枠。 */
    box: DrawioRect;
    /** まとまりを構成する図形（描く順）。 */
    items: DrawioShape[];
}

/** 図の要素。 */
export type DrawioItem = DrawioShape | DrawioLine | DrawioGroup;

/** 変換した図。 */
export interface DrawioDrawing {
    /** 要素全体の範囲（モデル座標、線の太さを含む）。 */
    bounds: DrawioRect;
    /** SVGの固有の寸法。画像としての表示寸法との比で縮尺を決める。 */
    viewSize?: { width: number; height: number };
    /** 描く順の要素。 */
    items: DrawioItem[];
}

/** 解析したスタイル。 */
interface DrawioStyle {
    /** `=`のない名前（ellipse・textなどの名前付きスタイル）。 */
    names: string[];
    /** `key=value`の値。名前付きスタイルの既定値を含む。 */
    values: Record<string, string>;
}

/** 標準図形の対応。nativeDirectionはExcelの図形の向き（draw.ioのdirectionとの差を回転にする）。 */
interface PresetSpec {
    /** Excelの標準図形の名前（prst）。 */
    name: string;
    /** Excelの図形が向いている方向。undefinedは向きのない図形（回転しない）。 */
    nativeDirection?: 'north' | 'east';
}

/** draw.ioの図形名から、Excelの標準図形への対応。 */
const PRESETS: Record<string, PresetSpec> = {
    rectangle: { name: 'rect' }, rect: { name: 'rect' }, label: { name: 'rect' }, partialRectangle: { name: 'rect' },
    ellipse: { name: 'ellipse' }, doubleEllipse: { name: 'ellipse' },
    rhombus: { name: 'diamond' },
    triangle: { name: 'triangle', nativeDirection: 'north' },
    hexagon: { name: 'hexagon' },
    cylinder: { name: 'can' }, cylinder3: { name: 'can' }, datastore: { name: 'can' },
    parallelogram: { name: 'parallelogram' },
    // draw.ioの既定（east）の台形は下辺が長く、Excelの台形と同じ向き。
    trapezoid: { name: 'trapezoid', nativeDirection: 'east' },
    cloud: { name: 'cloud' },
    process: { name: 'flowChartPredefinedProcess' },
    document: { name: 'flowChartDocument' },
    note: { name: 'foldedCorner' },
    step: { name: 'chevron', nativeDirection: 'east' },
    cross: { name: 'plus' },
    callout: { name: 'wedgeRectCallout' },
    singleArrow: { name: 'rightArrow', nativeDirection: 'east' },
    doubleArrow: { name: 'leftRightArrow', nativeDirection: 'east' },
    cube: { name: 'cube' },
    manualInput: { name: 'flowChartManualInput' },
    dataStorage: { name: 'flowChartOnlineStorage' },
    internalStorage: { name: 'flowChartInternalStorage' },
    delay: { name: 'flowChartDelay' },
    display: { name: 'flowChartDisplay' },
    offPageConnector: { name: 'flowChartOffpageConnector' },
    tape: { name: 'flowChartPunchedTape' },
    card: { name: 'flowChartPunchedCard' },
    sumEllipse: { name: 'flowChartSummingJunction' },
    orEllipse: { name: 'flowChartOr' },
    sortShape: { name: 'flowChartSort' },
    collate: { name: 'flowChartCollate' },
    'mxgraph.flowchart.process': { name: 'rect' },
    'mxgraph.flowchart.decision': { name: 'diamond' },
    'mxgraph.flowchart.terminator': { name: 'flowChartTerminator' },
    'mxgraph.flowchart.document': { name: 'flowChartDocument' },
    'mxgraph.flowchart.multi-document': { name: 'flowChartMultidocument' },
    'mxgraph.flowchart.data': { name: 'flowChartInputOutput' },
    'mxgraph.flowchart.manual_input': { name: 'flowChartManualInput' },
    'mxgraph.flowchart.manual_operation': { name: 'flowChartManualOperation' },
    'mxgraph.flowchart.predefined_process': { name: 'flowChartPredefinedProcess' },
    'mxgraph.flowchart.start_1': { name: 'ellipse' },
    'mxgraph.flowchart.start_2': { name: 'ellipse' },
    'mxgraph.flowchart.database': { name: 'can' },
    'mxgraph.flowchart.stored_data': { name: 'flowChartOnlineStorage' },
    'mxgraph.flowchart.delay': { name: 'flowChartDelay' },
    'mxgraph.flowchart.preparation': { name: 'flowChartPreparation' },
    'mxgraph.flowchart.extract_or_measurement': { name: 'flowChartExtract' },
    'mxgraph.flowchart.merge_or_storage': { name: 'flowChartMerge' },
    'mxgraph.flowchart.on-page_reference': { name: 'flowChartConnector' },
    'mxgraph.flowchart.off-page_reference': { name: 'flowChartOffpageConnector' },
    'mxgraph.flowchart.or': { name: 'flowChartOr' },
    'mxgraph.flowchart.summing_function': { name: 'flowChartSummingJunction' },
    'mxgraph.flowchart.sort': { name: 'flowChartSort' },
    'mxgraph.flowchart.collate': { name: 'flowChartCollate' },
    'mxgraph.flowchart.punched_tape': { name: 'flowChartPunchedTape' },
    'mxgraph.flowchart.card': { name: 'flowChartPunchedCard' },
    'mxgraph.flowchart.display': { name: 'flowChartDisplay' },
    'mxgraph.flowchart.loop_limit': { name: 'flowChartAlternateProcess' },
    'mxgraph.flowchart.internal_storage': { name: 'flowChartInternalStorage' },
    'mxgraph.flowchart.paper_tape': { name: 'flowChartPunchedTape' },
    'mxgraph.flowchart.direct_data': { name: 'flowChartMagneticDrum' },
    'mxgraph.flowchart.sequential_data': { name: 'flowChartMagneticTape' },
    'mxgraph.flowchart.annotation_1': { name: 'leftBracket' }
};

/** 名前付きスタイルが含む既定値（draw.ioの既定のスタイルシートのうち、見た目に関わる値）。 */
const NAMED_STYLES: Record<string, Record<string, string>> = {
    text: { fillColor: 'none', strokeColor: 'none' },
    edgeLabel: { fillColor: 'none', strokeColor: 'none', labelBackgroundColor: '#ffffff' },
    group: { shape: 'group' },
    swimlane: { shape: 'swimlane' },
    ellipse: { shape: 'ellipse' },
    rhombus: { shape: 'rhombus' },
    triangle: { shape: 'triangle' },
    line: { shape: 'line' },
    image: { shape: 'image' },
    label: { shape: 'label' }
};

/** 名前で書ける基本色。draw.ioの図に現れる名前だけ。 */
const NAMED_COLORS: Record<string, string> = {
    white: 'FFFFFF', black: '000000', red: 'FF0000', green: '008000', blue: '0000FF', yellow: 'FFFF00',
    gray: '808080', grey: '808080', orange: 'FFA500', purple: '800080'
};

/** draw.ioの矢印の名前から、Excelの線の端の種類への対応。 */
const ARROWS: Record<string, DrawioArrow['type']> = {
    classic: 'triangle', classicThin: 'triangle', block: 'triangle', blockThin: 'triangle', async: 'triangle',
    open: 'arrow', openThin: 'arrow', openAsync: 'arrow',
    oval: 'oval', diamond: 'diamond', diamondThin: 'diamond'
};

/** 総称名・draw.ioの既定のフォント。本文のフォントで置き換える。 */
const DEFAULT_FONTS = new Set(['helvetica', 'sans-serif', 'serif', 'monospace', 'system-ui', 'arial, helvetica']);

/**
 * 辺の端点を図形に接続するとみなす、端点と接続点（四角形の辺の中点・ひし形の頂点）との距離の上限（モデル座標のピクセル）。
 * Excelは接続した図形を動かすと線の端を接続点へ引き直すため、接続点から離れた端点を接続すると、動かしたときに線が
 * 接続点へ寄って形が変わる（ガントの目盛りの線が帯の中央に集まるなど）。丸めの誤差だけを許す小さな値にする。
 */
const SITE_TOLERANCE = 1.5;

/**
 * Z字の折れ線をコネクタにするときの、中央の縦の区間の位置の許容差（始点から終点までの横の割合、0.5からのずれ）。
 * LibreOffice Calcはコネクタの中央の区間の位置（adj1）を読まずに枠の中央へ描くため、中央からこれを超えてずれる経路は
 * コネクタにしない。draw.ioの自動の経路は中央を通ることが多く、丸めの誤差だけを許す小さな値にする。
 */
const MIDDLE_TOLERANCE = 0.005;

/** ページを特定できるとみなす、SVGの寸法と図の範囲の差の上限（比率）。 */
const PAGE_MATCH_TOLERANCE = 0.2;

/**
 * 対応表を、表自身が持つキーだけで引く。図のスタイルの値（`constructor`・`toString`など）で
 * Objectのプロトタイプの値を拾い、Excelが開けない図形名を書き出さないようにする。
 * @param table - 対応表。
 * @param key - キー。
 * @returns 値。表自身のキーでなければundefined。
 */
function own<T>(table: Record<string, T>, key: string): T | undefined {
    return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * 座標・寸法の絶対値の上限（モデル座標のピクセル、約26m）。EMU（×9525）にしてもint32に収まる値にする。
 * ST_Coordinateはスキーマ上はlongだが、Officeの実装はint32に制限するものがある（MS-OI29500）ため。
 * 書き出しでは、最上位の要素の位置・大きさは画像の枠へ縮尺した値になるが、1つのセルの複数の図形のまとまり（stencil）の子の座標と
 * フリーフォームの経路はモデル座標をそのままEMUにして書く（drawioXml.ts）。
 * 文字の内側の余白（int32の範囲）・線の太さ・回転・調整値の範囲は、書き出し側で丸める。
 * 外接枠は線の太さの半分を含むため、極端に太い線の図はこの上限を超えて画像へ戻る。
 */
const MAX_COORDINATE = 100_000;
/** CSSピクセルからEMUへの換算（drawioXml.tsと同じ値）。書き出し時の伸縮を検査で同じ式に再現するために使う。 */
const EMU_PER_PIXEL = 9525;

/** 変換中に集める、近似した内容。図ごとに1件の警告にまとめる。 */
interface ConversionNotes {
    /** 四角形で代用した図形の名前。 */
    shapes: Set<string>;
    /** 矢印なしにした矢印の名前。 */
    arrows: Set<string>;
    /** stencilの中の、描けない要素の名前。 */
    stencilElements: Set<string>;
    /** 塗りなし（startFill・endFill=0）の指定を、Excelに白抜きがないため塗りつぶしで描いた矢印の名前。 */
    hollowArrows: Set<string>;
}

/**
 * SVGがdraw.ioの図なら、Excelの図形の中間表現へ変換する。
 * @param svg - SVG文書の文字列。
 * @param warnings - 近似した内容の警告の追加先（図ごとに最大4件）。
 * @param app - 警告に書く、図形を描くアプリの名前。
 * @returns 変換した図。draw.ioの図を含まないSVGならundefined。
 * @throws Error - 図が壊れている、描ける要素がない、SVGに表示されたページを特定できない場合。呼び出し側は画像へ戻す。
 */
export function convertDrawioSvg(svg: string, warnings: string[], app: 'Excel' | 'Word' = 'Excel'): DrawioDrawing | undefined {
    const budget = createInflateBudget();
    const source = readDrawioSource(svg, budget);
    if (!source) return undefined;
    const candidates = source.pages.map((page) => {
        const notes: ConversionNotes = { shapes: new Set(), arrows: new Set(), stencilElements: new Set(), hollowArrows: new Set() };
        return { drawing: convertPage(page, notes, budget), notes };
    }).filter((candidate) => candidate.drawing.items.length);
    if (!candidates.length) throw new Error('the diagram has no shapes');
    const chosen = choosePage(candidates, source.viewSize);
    if (!chosen) throw new Error('the page shown in the SVG could not be identified among the diagram pages');
    const { notes } = chosen;
    // SVGの寸法も書き出し（図を画像の枠へ収める縮尺）に使うため、寸法を付けた後の図を検査する。
    const drawing: DrawioDrawing = { ...nearOrigin(chosen.drawing), viewSize: source.viewSize };
    validateDrawing(drawing, app);
    if (notes.shapes.size) warnings.push(`A draw.io diagram has shapes with no ${app} equivalent; they were drawn as rectangles: ${[...notes.shapes].sort().join(', ')}`);
    if (notes.arrows.size) warnings.push(`A draw.io diagram has arrowheads with no ${app} equivalent; they were omitted: ${[...notes.arrows].sort().join(', ')}`);
    if (notes.hollowArrows.size) warnings.push(`A draw.io diagram has hollow arrowheads that ${app} draws filled: ${[...notes.hollowArrows].sort().join(', ')}`);
    if (notes.stencilElements.size) warnings.push(`A draw.io diagram has custom shape parts that ${app} shapes cannot hold; they were omitted: ${[...notes.stencilElements].sort().join(', ')}`);
    return drawing;
}

/**
 * 画像がdraw.ioの図なら図形の中間表現へ変換する。1つの図の失敗で文書全体を失敗させず、画像のまま置いて警告する。
 * @param image - 抽出した画像（抽出の指定svgSourcesでSVGの原文を持つもの）。
 * @param warnings - 警告の追加先。
 * @param app - 警告に書く、図形を描くアプリの名前。
 * @returns 変換した図。SVGでない・draw.ioの図でない・変換できない場合はundefined。
 */
export function drawioDiagramOf(image: DocxImage, warnings: string[], app: 'Excel' | 'Word'): DrawioDrawing | undefined {
    if (!image.svgSource) return undefined;
    const svg = svgTextFromDataUrl(image.svgSource);
    if (!svg) return undefined;
    const label = image.alt ? `: ${image.alt.slice(0, 200)}` : '';
    try {
        const notes: string[] = [];
        const drawing = convertDrawioSvg(svg, notes, app);
        for (const note of notes) warnings.push(`${note}${label}`);
        return drawing;
    } catch (error) {
        const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0];
        warnings.push(`A draw.io diagram could not be converted to ${app} shapes and was placed as a picture (${reason})${label}`);
        return undefined;
    }
}

/**
 * SVGに表示されたページを選ぶ。1ページならそれを、複数なら範囲の寸法がSVGの寸法に最も近いページを選ぶ。
 * draw.ioのSVGは全ページを持つが、描画は書き出したときの1ページだけのため。
 * @param candidates - 描ける要素のあるページの変換結果。
 * @param viewSize - SVGの固有の寸法。
 * @returns 選んだページ。複数ページで、寸法の差が許容範囲を超える場合はundefined。
 */
function choosePage<T extends { drawing: DrawioDrawing }>(candidates: T[], viewSize: { width: number; height: number } | undefined): T | undefined {
    if (candidates.length === 1) return candidates[0];
    if (!viewSize) return undefined;
    /** 寸法の差の比率。 */
    const difference = (drawing: DrawioDrawing): number => Math.max(
        Math.abs(drawing.bounds.width - viewSize.width) / viewSize.width,
        Math.abs(drawing.bounds.height - viewSize.height) / viewSize.height);
    const best = candidates.reduce((left, right) => difference(right.drawing) < difference(left.drawing) ? right : left);
    return difference(best.drawing) <= PAGE_MATCH_TOLERANCE ? best : undefined;
}

/** 1ページの変換中の状態。 */
interface PageContext {
    /** IDからセル。 */
    cells: Map<string, DrawioCell>;
    /** セルのスタイルの解析結果。 */
    styles: Map<DrawioCell, DrawioStyle>;
    /** 頂点の絶対位置の枠（求めた分だけ）。 */
    boxes: Map<string, DrawioRect | undefined>;
    /** 辺の経路（求めた分だけ）。 */
    paths: Map<string, DrawioPoint[] | undefined>;
    /** セルが表示されるか（求めた分だけ）。祖先をたどる処理を各セルで繰り返さないため。 */
    shown: Map<DrawioCell, boolean>;
    /** セルの祖先のうち最も近い折りたたまれたセル（求めた分だけ。なければnull）。端点の判定を各辺で繰り返さないため。 */
    collapsedAncestors: Map<DrawioCell, DrawioCell | null>;
    /** 辺の端点として描くセル（求めた分だけ。端点なしはnull）。深い入れ子と多数の辺で処理が2乗に伸びないよう覚えておく。 */
    terminals: Map<DrawioCell, DrawioCell | null>;
    /** 近似した内容の記録先（図ごとの警告にまとめる）。 */
    notes: ConversionNotes;
    /** 展開量の残り（stencilの展開に使う）。 */
    budget: InflateBudget;
}

/**
 * 1ページを変換する。
 * @param page - ページ。
 * @param notes - 近似した内容の記録先。
 * @param budget - 展開量の残り。
 * @returns 変換した図（viewSizeなし）。
 */
function convertPage(page: DrawioPage, notes: ConversionNotes, budget: InflateBudget): DrawioDrawing {
    const context: PageContext = {
        cells: new Map(page.cells.map((cell) => [cell.id, cell])),
        styles: new Map(page.cells.map((cell) => [cell, parseStyle(cell.style)])),
        boxes: new Map(),
        paths: new Map(),
        shown: new Map(),
        collapsedAncestors: new Map(),
        terminals: new Map(),
        notes,
        budget
    };
    const items: DrawioItem[] = [];
    for (const cell of page.cells) {
        if (!isShown(cell, context)) continue;
        if (cell.edge) items.push(...edgeItems(cell, context));
        else if (cell.vertex) items.push(...vertexItems(cell, context));
    }
    return { bounds: boundsOf(items), items };
}

/**
 * セルとその祖先（レイヤーを含む）がすべて表示され、祖先に折りたたまれたコンテナがないか。結果は覚えておき、
 * 深い入れ子でも各セルを1回だけ調べる。親の参照が循環するセルは表示しない。
 * @param cell - セル。
 * @param context - ページの状態。
 * @returns 表示されるならtrue。
 */
function isShown(cell: DrawioCell, context: PageContext): boolean {
    const chain: DrawioCell[] = [];
    const onChain = new Set<DrawioCell>();
    let result = true;
    for (let current: DrawioCell | undefined = cell; current; current = current.parent ? context.cells.get(current.parent) : undefined) {
        const known = context.shown.get(current);
        if (known !== undefined) {
            // 覚えた祖先が表示されても、それが折りたたまれていれば子孫は描かない。
            result = known && !(chain.length && current.collapsed);
            break;
        }
        if (onChain.has(current) || !current.visible || (chain.length && current.collapsed)) {
            result = false;
            break;
        }
        chain.push(current);
        onChain.add(current);
    }
    // 途中のセルは、自分より上の判定だけで決まる。折りたたまれたセル自身は表示し、その子孫だけを描かない。
    for (let index = chain.length - 1; index >= 0; index -= 1) {
        const current = chain[index];
        if (!result) {
            context.shown.set(current, false);
            continue;
        }
        context.shown.set(current, true);
        if (current.collapsed && index > 0) result = false;
    }
    return context.shown.get(cell) ?? result;
}

/**
 * スタイル文字列を解析する。名前付きスタイルの既定値を先に置き、明示の値で上書きする。
 * @param text - `name;key=value;...`の文字列。
 * @returns 解析結果。
 */
function parseStyle(text: string): DrawioStyle {
    const names: string[] = [];
    const explicit: Record<string, string> = {};
    for (const part of text.split(';')) {
        if (!part) continue;
        const equals = part.indexOf('=');
        if (equals < 0) names.push(part.trim());
        else explicit[part.slice(0, equals).trim()] = part.slice(equals + 1).trim();
    }
    const values: Record<string, string> = {};
    for (const name of names) {
        Object.assign(values, own(NAMED_STYLES, name) ?? (own(PRESETS, name) && !values.shape ? { shape: name } : {}));
    }
    return { names, values: Object.assign(values, explicit) };
}

/**
 * スタイルの数値を読む。
 * @param style - スタイル。
 * @param key - キー。
 * @param fallback - 値がない・数値でない場合の値。
 * @returns 数値。
 */
function numberOf(style: DrawioStyle, key: string, fallback: number): number {
    const value = Number(style.values[key]);
    return style.values[key] !== undefined && style.values[key] !== '' && Number.isFinite(value) ? value : fallback;
}

/**
 * draw.ioの色の値を`RRGGBB`にする。
 * @param value - 色の値（`#RGB`・`#RRGGBB`・`none`・`default`・`light-dark(a,b)`・基本色の名前）。
 * @param fallback - 値がない・`default`・解釈できない場合の色（undefinedなら描かない）。
 * @returns 色。`none`ならundefined。
 */
function colorOf(value: string | undefined, fallback: string | undefined): string | undefined {
    if (value === undefined || value === '' || value === 'default' || value === 'inherit') return fallback;
    if (value === 'none' || value === 'transparent') return undefined;
    const lightDark = /^light-dark\(\s*([^,]+),/i.exec(value);
    if (lightDark) return colorOf(lightDark[1].trim(), fallback);
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
    if (hex) {
        const digits = hex[1].length === 3 ? [...hex[1]].map((digit) => digit + digit).join('') : hex[1];
        return digits.toUpperCase();
    }
    return own(NAMED_COLORS, value.toLowerCase()) ?? fallback;
}

/**
 * 頂点の塗りと線を求める。draw.ioの既定は白の塗りと黒の線。
 * @param style - スタイル。
 * @returns 塗りと線。
 */
function vertexPaint(style: DrawioStyle): DrawioPaint {
    const opacity = numberOf(style, 'opacity', 100) / 100;
    return {
        fill: colorOf(style.values.fillColor, 'FFFFFF'),
        fillAlpha: clamp01(opacity * numberOf(style, 'fillOpacity', 100) / 100),
        stroke: colorOf(style.values.strokeColor, '000000'),
        strokeAlpha: clamp01(opacity * numberOf(style, 'strokeOpacity', 100) / 100),
        strokeWidth: Math.max(0, numberOf(style, 'strokeWidth', 1)),
        dashed: style.values.dashed === '1',
        ...dashOf(style)
    };
}

/**
 * スタイルのdashPatternを、線の太さに対する倍率の線と間隔の並びにする。draw.ioの長さは線の太さの倍率で、
 * fixDash=1のときは線の太さによらないピクセル。個数が奇数ならSVGと同じく2回繰り返して偶数個にする。
 * @param style - スタイル。
 * @returns dashを持つオブジェクト。破線でない・dashPatternがない・正の有限な数でない値がある場合は空のオブジェクト。
 */
function dashOf(style: DrawioStyle): { dash?: number[] } {
    if (style.values.dashed !== '1' || !style.values.dashPattern) return {};
    const lengths = style.values.dashPattern.trim().split(/[\s,]+/).map(Number);
    if (!lengths.length || !lengths.every((length) => Number.isFinite(length) && length > 0)) return {};
    const width = Math.max(0, numberOf(style, 'strokeWidth', 1));
    const scale = style.values.fixDash === '1' ? (width > 0 ? 1 / width : 1) : 1;
    const pairs = lengths.length % 2 ? [...lengths, ...lengths] : lengths;
    return { dash: pairs.map((length) => length * scale) };
}

/**
 * 値を0〜1へ収める。
 * @param value - 値。
 * @returns 収めた値。
 */
function clamp01(value: number): number {
    return Math.min(1, Math.max(0, value));
}

/**
 * セルの図形名を求める。
 * @param style - スタイル。
 * @returns 図形名（既定はrectangle）。
 */
function shapeNameOf(style: DrawioStyle): string {
    return style.values.shape || 'rectangle';
}

/**
 * 頂点の絶対位置の枠を求める（結果は覚えておく）。親が頂点（グループ・コンテナ）なら親の位置からの相対位置として足す。
 * 深い入れ子でも呼び出しのスタックを使い切らないよう、まだ求めていない祖先の頂点を集めてから、上から順に求める。
 * @param cell - 頂点。
 * @param context - ページの状態。
 * @returns 枠。位置がない・親が辺の場合はundefined。
 */
function vertexBox(cell: DrawioCell, context: PageContext): DrawioRect | undefined {
    if (context.boxes.has(cell.id)) return context.boxes.get(cell.id);
    const chain: DrawioCell[] = [];
    for (let current: DrawioCell | undefined = cell; current && !context.boxes.has(current.id);) {
        chain.push(current);
        // 循環した親の参照で止まるよう、計算中の印を先に置く（循環の先頭の頂点は親の位置なしとして求まる）。
        context.boxes.set(current.id, undefined);
        const parent: DrawioCell | undefined = current.parent ? context.cells.get(current.parent) : undefined;
        current = parent?.vertex && !parent.edge ? parent : undefined;
    }
    for (let index = chain.length - 1; index >= 0; index -= 1) context.boxes.set(chain[index].id, ownBox(chain[index], context));
    return context.boxes.get(cell.id);
}

/**
 * 親の枠が求まっている前提で、頂点1つの絶対位置の枠を求める（vertexBoxから上の頂点から順に呼ぶ）。
 * @param cell - 頂点。
 * @param context - ページの状態（親の頂点の枠はcontext.boxesにある。計算中ならundefined）。
 * @returns 枠。位置がない・親が辺の場合はundefined。
 */
function ownBox(cell: DrawioCell, context: PageContext): DrawioRect | undefined {
    const geometry = cell.geometry;
    let box: DrawioRect | undefined;
    if (geometry) {
        const parent = cell.parent ? context.cells.get(cell.parent) : undefined;
        if (!parent?.edge) {
            const parentBox = parent?.vertex ? context.boxes.get(parent.id) : undefined;
            const offset = geometry.offset ?? { x: 0, y: 0 };
            if (geometry.relative && parentBox) {
                box = {
                    x: parentBox.x + geometry.x * parentBox.width + offset.x,
                    y: parentBox.y + geometry.y * parentBox.height + offset.y,
                    width: geometry.width, height: geometry.height
                };
            } else {
                box = { x: (parentBox?.x ?? 0) + geometry.x, y: (parentBox?.y ?? 0) + geometry.y, width: geometry.width, height: geometry.height };
            }
        } else if (geometry.relative) {
            // 辺の子の頂点（端の飾り・番号の印など）: draw.ioのmxGraphView.getPointと同じく、辺の経路に沿った位置
            // （xは-1〜1の相対位置、yは経路に垂直なずれ、offsetを足す）を枠の左上にする。
            const points = edgePath(parent, context);
            if (points) {
                const at = pointAlong(points, geometry.x, geometry.y, geometry.offset);
                box = { x: at.x, y: at.y, width: geometry.width, height: geometry.height };
            }
        }
    }
    return box;
}

/**
 * セルの子の座標の原点（親が頂点ならその左上、それ以外は0）。
 * @param cell - セル。
 * @param context - ページの状態。
 * @returns 原点。
 */
function originOf(cell: DrawioCell, context: PageContext): DrawioPoint {
    const parent = cell.parent ? context.cells.get(cell.parent) : undefined;
    const box = parent?.vertex ? vertexBox(parent, context) : undefined;
    return box ? { x: box.x, y: box.y } : { x: 0, y: 0 };
}

/**
 * 頂点を図形にする。
 * @param cell - 頂点。
 * @param context - ページの状態。
 * @returns 図形（ラベルの文字枠を含む）。描かない頂点（グループなど）は空。
 */
function vertexItems(cell: DrawioCell, context: PageContext): DrawioItem[] {
    const style = context.styles.get(cell)!;
    const parent = cell.parent ? context.cells.get(cell.parent) : undefined;
    // 大きさのない辺の子（辺のラベル）と相対位置でない辺の子は、文字枠にして経路上の点を中心に置く。大きさがあり相対位置の
    // 辺の子（端の飾り・番号の印）は、普通の頂点と同じく図形にする（位置はvertexBoxが辺の経路から求める）。
    if (parent?.edge && !(cell.geometry?.relative && cell.geometry.width > 0 && cell.geometry.height > 0)) {
        return edgeChildLabel(cell, parent, style, context);
    }
    const box = vertexBox(cell, context);
    if (!box) return [];
    const shape = shapeNameOf(style);
    if (shape === 'group') return [];
    const paint = vertexPaint(style);
    const text = textOf(cell.value, style);
    const rotation = numberOf(style, 'rotation', 0);
    const labelOutside = (style.values.labelPosition && style.values.labelPosition !== 'center')
        || (style.values.verticalLabelPosition && style.values.verticalLabelPosition !== 'middle');
    let inner = labelOutside ? undefined : text;
    // 余白（spacing）が図形より大きく文字の領域の幅・高さが0以下になる図形（円グラフの凡例の色見本など）は、文字の位置を
    // 描くアプリに任せず、draw.ioと同じ位置に置いた別の文字枠にする。回転した図形とスイムレーンは対象外。
    let detached: DrawioShape | undefined;
    if (inner && shape !== 'swimlane' && rotation === 0
        && (box.width - inner.insets.left - inner.insets.right <= 0 || box.height - inner.insets.top - inner.insets.bottom <= 0)) {
        detached = detachedLabel(box, inner, style);
        inner = undefined;
    }
    let items: DrawioItem[];
    if (shape === 'swimlane') {
        items = swimlaneItems(cell, box, style, paint, text);
    } else if (shape === 'line') {
        const vertical = style.values.direction === 'south' || style.values.direction === 'north';
        const points = vertical
            ? [{ x: box.x + box.width / 2, y: box.y }, { x: box.x + box.width / 2, y: box.y + box.height }]
            : [{ x: box.x, y: box.y + box.height / 2 }, { x: box.x + box.width, y: box.y + box.height / 2 }];
        items = [{ type: 'line', points, curved: false, paint: { ...paint, fill: undefined } }];
        if (inner) items.push(labelBox(box, inner, style));
    } else if (/^stencil\(/.test(shape)) {
        items = stencilItems(cell, shape.slice(8, shape.endsWith(')') ? -1 : undefined), box, paint, inner, rotation, context);
    } else {
        items = presetShape(cell, shape, box, style, paint, inner, rotation, context.notes);
    }
    if (text && labelOutside && shape !== 'swimlane') items.push(outsideLabel(box, text, style));
    if (detached) items.push(detached);
    return items;
}

/**
 * 文字の領域（図形の枠から余白を除いた範囲）の幅・高さが0以下の図形の文字を、別の文字枠にする。draw.ioは折り返さない文字を
 * 文字の領域を基準に揃える（中央揃えは領域の中心、左揃えは領域の左端、右揃えは右端。縦も同じ）ため、同じ位置に置く。
 * 文字枠の大きさは文字の大きさの見積もり（centeredBox）で、文字枠の余白は0、折り返さない。
 * @param box - 図形の枠。
 * @param text - 図形の文字。
 * @param style - スタイル（ラベルの背景色・枠線の色）。
 * @returns 文字枠。
 */
function detachedLabel(box: DrawioRect, text: DrawioText, style: DrawioStyle): DrawioShape {
    const left = box.x + text.insets.left;
    const right = box.x + box.width - text.insets.right;
    const top = box.y + text.insets.top;
    const bottom = box.y + box.height - text.insets.bottom;
    const plain: DrawioText = { ...text, insets: { left: 0, top: 0, right: 0, bottom: 0 }, wrap: false };
    const size = centeredBox({ x: 0, y: 0 }, plain);
    const x = text.align === 'l' ? left : text.align === 'r' ? right - size.width : (left + right) / 2 - size.width / 2;
    const y = text.anchor === 't' ? top : text.anchor === 'b' ? bottom - size.height : (top + bottom) / 2 - size.height / 2;
    return labelBox({ x, y, width: size.width, height: size.height }, plain, style);
}

/**
 * 標準図形にする。対応のない図形は四角形にして記録する。
 * @param cell - 頂点。
 * @param shape - draw.ioの図形名。
 * @param box - 枠。
 * @param style - スタイル。
 * @param paint - 塗りと線。
 * @param text - 図形の中の文字。
 * @param rotation - スタイルの回転（度）。
 * @param notes - 近似した内容の記録先。
 * @returns 図形。向きで縦横を入れ替えた図形は文字が横倒しにならないよう、文字を別の文字枠にして後ろに加える。
 */
function presetShape(
    cell: DrawioCell, shape: string, box: DrawioRect, style: DrawioStyle, paint: DrawioPaint,
    text: DrawioText | undefined, rotation: number, notes: ConversionNotes
): DrawioItem[] {
    let spec = own(PRESETS, shape);
    if (!spec) {
        notes.shapes.add(shape.length > 60 ? `${shape.slice(0, 60)}...` : shape);
        spec = PRESETS.rectangle;
    }
    let geometry: DrawioGeometryKind = { type: 'preset', name: spec.name };
    if (spec.name === 'rect' && style.values.rounded === '1') {
        const radius = style.values.absoluteArcSize === '1'
            ? Math.min(box.width / 2, box.height / 2, numberOf(style, 'arcSize', 10) / 2)
            : Math.min(box.width, box.height) * numberOf(style, 'arcSize', 15) / 100;
        const shortSide = Math.min(box.width, box.height);
        // 負や極端なarcSizeでも、roundRectの調整値の範囲（0〜50000）に収める。求められない値（NaN）は0にする。
        const adj = shortSide > 0 ? Math.max(0, Math.min(50000, Math.round(radius / shortSide * 100000))) : 0;
        geometry = { type: 'preset', name: 'roundRect', adjust: { adj: Number.isFinite(adj) ? adj : 0 } };
    }
    const turn = directionTurn(spec, style.values.direction);
    const swapped = turn % 180 !== 0;
    const shapeBox = swapped
        ? { x: box.x + (box.width - box.height) / 2, y: box.y + (box.height - box.width) / 2, width: box.height, height: box.width }
        : box;
    const item: DrawioShape = {
        type: 'shape', cellId: cell.id, box: shapeBox, rotation: normalizeDegrees(turn + rotation), geometry, paint,
        text: swapped ? undefined : text,
        // draw.ioの「テキスト」（textスタイル）は文字だけの図形のため、Excelでもテキストボックスにする。
        textBox: style.names.includes('text') || undefined
    };
    return swapped && text ? [item, { ...labelBox(box, text, style), rotation: normalizeDegrees(rotation) }] : [item];
}

/**
 * draw.ioのdirectionを、Excelの図形の向きからの回転（度）にする。
 * @param spec - 標準図形の対応。
 * @param direction - draw.ioのdirection（既定はeast）。
 * @returns 回転（0・90・180・270）。向きのない図形は0。
 */
function directionTurn(spec: PresetSpec, direction: string | undefined): number {
    if (!spec.nativeDirection) return 0;
    const angles: Record<string, number> = { north: 0, east: 90, south: 180, west: 270 };
    // directionは図の文字列なので、constructorなど表自身にないキーは既定のeastとして扱う。
    const target = own(angles, direction ?? 'east') ?? 90;
    return normalizeDegrees(target - angles[spec.nativeDirection]);
}

/**
 * 角度を0以上360未満にする。
 * @param degrees - 角度。
 * @returns 正規化した角度。
 */
function normalizeDegrees(degrees: number): number {
    return ((degrees % 360) + 360) % 360;
}

/**
 * スイムレーン（見出し付きの枠）を、外枠と見出しの2つの図形にする。
 * @param cell - 頂点。
 * @param box - 枠。
 * @param style - スタイル。
 * @param paint - 塗りと線（見出しの塗りはfillColor）。
 * @param text - 見出しの文字。
 * @returns 外枠と見出し。
 */
function swimlaneItems(cell: DrawioCell, box: DrawioRect, style: DrawioStyle, paint: DrawioPaint, text: DrawioText | undefined): DrawioItem[] {
    const horizontal = style.values.horizontal !== '0';
    const size = Math.min(numberOf(style, 'startSize', 23), horizontal ? box.height : box.width);
    const header = horizontal ? { ...box, height: size } : { ...box, width: size };
    const body: DrawioShape = {
        type: 'shape', cellId: cell.id, box, rotation: 0, geometry: { type: 'preset', name: 'rect' },
        paint: { ...paint, fill: colorOf(style.values.swimlaneFillColor, undefined) }
    };
    const title: DrawioShape = {
        type: 'shape', box: header, rotation: 0, geometry: { type: 'preset', name: 'rect' }, paint,
        text: text ? { ...text, anchor: 'ctr', vertical: !horizontal } : undefined
    };
    return [body, title];
}

/**
 * 図形の外に置かれたラベル（labelPosition・verticalLabelPosition）を文字枠にする。
 * draw.ioはラベルの枠を、図形の枠を幅・高さの分だけずらした位置に置く。
 * @param box - 図形の枠。
 * @param text - 文字。
 * @param style - スタイル。
 * @returns 文字枠。
 */
function outsideLabel(box: DrawioRect, text: DrawioText, style: DrawioStyle): DrawioShape {
    const dx = style.values.labelPosition === 'left' ? -box.width : style.values.labelPosition === 'right' ? box.width : 0;
    const dy = style.values.verticalLabelPosition === 'top' ? -box.height : style.values.verticalLabelPosition === 'bottom' ? box.height : 0;
    return labelBox({ ...box, x: box.x + dx, y: box.y + dy }, text, style);
}

/**
 * 文字だけの枠を作る。背景はlabelBackgroundColor、枠線はlabelBorderColor。
 * @param box - 枠。
 * @param text - 文字。
 * @param style - スタイル。
 * @returns 文字枠。
 */
function labelBox(box: DrawioRect, text: DrawioText, style: DrawioStyle): DrawioShape {
    return {
        type: 'shape', box, rotation: 0, geometry: { type: 'preset', name: 'rect' }, textBox: true, text,
        paint: {
            fill: colorOf(style.values.labelBackgroundColor, undefined), fillAlpha: 1,
            stroke: colorOf(style.values.labelBorderColor, undefined), strokeAlpha: 1, strokeWidth: 1, dashed: false
        }
    };
}

/**
 * ラベルの文字と書式を求める。
 * @param value - セルの値。
 * @param style - スタイル。
 * @returns 文字。空なら undefined。
 */
function textOf(value: string, style: DrawioStyle): DrawioText | undefined {
    const html = style.values.html === '1';
    const runs = html ? labelRuns(value) : undefined;
    const lines = runs ? runs.map((line) => line.map((run) => run.text).join('')) : labelLines(value);
    if (!lines.length) return undefined;
    const formatted = runs?.some((line) => line.some((run) => run.bold || run.italic || run.color));
    const fontStyle = numberOf(style, 'fontStyle', 0);
    const spacing = numberOf(style, 'spacing', 2);
    const family = style.values.fontFamily?.split(',')[0].trim().replace(/^["']|["']$/g, '');
    return {
        lines,
        ...(formatted ? { runs } : {}),
        fontSize: Math.max(1, numberOf(style, 'fontSize', 11)),
        fontFamily: family && !DEFAULT_FONTS.has(family.toLowerCase()) ? family : undefined,
        color: colorOf(style.values.fontColor, '000000') ?? '000000',
        bold: (fontStyle & 1) !== 0,
        italic: (fontStyle & 2) !== 0,
        underline: (fontStyle & 4) !== 0,
        strike: (fontStyle & 8) !== 0,
        align: style.values.align === 'left' ? 'l' : style.values.align === 'right' ? 'r' : 'ctr',
        anchor: style.values.verticalAlign === 'top' ? 't' : style.values.verticalAlign === 'bottom' ? 'b' : 'ctr',
        wrap: style.values.whiteSpace === 'wrap',
        insets: {
            left: Math.max(0, spacing + numberOf(style, 'spacingLeft', 0)),
            top: Math.max(0, spacing + numberOf(style, 'spacingTop', 0)),
            right: Math.max(0, spacing + numberOf(style, 'spacingRight', 0)),
            bottom: Math.max(0, spacing + numberOf(style, 'spacingBottom', 0))
        }
    };
}

/** HTMLのラベルの改行の印（改行・段落の要素を置き換える）。ラベルの文字に現れないNUL文字を使う。 */
const LINE_MARK = '\u0000';
/** 閉じ要素を持たない（書式の入れ子に積まない）HTMLの要素。 */
const VOID_ELEMENTS = new Set(['img', 'hr', 'input', 'meta', 'link', 'wbr', 'col', 'area', 'source']);

/**
 * HTMLのラベルを、行ごとのランに分ける。改行・段落の要素の扱いはlabelLinesと同じ（行の文字列が一致する）。
 * そのほかの要素は除き、太字（b・strong、spanのfont-weight）・斜体（i・em）・文字色（fontのcolor、spanのcolor）だけを
 * ランの書式として残す。閉じていない要素はラベルの終わりまで続くものとして扱い、対応のない閉じ要素は無視する。
 * @param value - セルの値（HTML）。
 * @returns 行ごとのラン。各行の末尾の空白と、前後の空行は除く。文字がなければ空の配列。
 */
function labelRuns(value: string): DrawioRun[][] {
    const block = '(?:div|p|li|h[1-6]|tr)';
    const marked = value
        .replace(/<br\s*\/?>/gi, LINE_MARK)
        .replace(new RegExp(`</${block}>\\s*<${block}\\b[^>]*>`, 'gi'), LINE_MARK)
        .replace(new RegExp(`</?${block}\\b[^>]*>`, 'gi'), LINE_MARK);
    /** 開いている要素と、その要素が与える書式。 */
    const stack: Array<{ name: string; bold?: boolean; italic?: boolean; color?: string }> = [];
    const lines: DrawioRun[][] = [[]];
    for (const token of marked.split(/(<[^>]*>)/)) {
        const tag = /^<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>$/.exec(token);
        if (tag) {
            const name = tag[2].toLowerCase();
            if (tag[1]) {
                const index = stack.map((entry) => entry.name).lastIndexOf(name);
                if (index >= 0) stack.length = index;
            } else if (!tag[4] && !VOID_ELEMENTS.has(name)) {
                const attributes = decodeHTML(tag[3]);
                const css = /\bstyle\s*=\s*(["'])(.*?)\1/i.exec(attributes)?.[2] ?? '';
                const weight = /(?:^|;)\s*font-weight\s*:\s*([^;]+)/i.exec(css)?.[1].trim().toLowerCase();
                const fontColor = name === 'font' ? /\bcolor\s*=\s*(["'])(.*?)\1/i.exec(attributes)?.[2] : undefined;
                const cssColor = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(css)?.[1].trim();
                stack.push({
                    name,
                    bold: name === 'b' || name === 'strong' || weight === 'bold' || weight === 'bolder' || Number(weight) >= 600 || undefined,
                    italic: name === 'i' || name === 'em' || undefined,
                    color: colorOf(fontColor ?? cssColor, undefined)
                });
            }
            continue;
        }
        if (token.startsWith('<')) continue;
        const bold = stack.some((entry) => entry.bold) || undefined;
        const italic = stack.some((entry) => entry.italic) || undefined;
        const color = [...stack].reverse().find((entry) => entry.color)?.color;
        decodeHTML(token).replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').split(/[\n\u0000]/).forEach((part, index) => {
            if (index) lines.push([]);
            if (part) lines[lines.length - 1].push({ text: part, ...(bold ? { bold } : {}), ...(italic ? { italic } : {}), ...(color ? { color } : {}) });
        });
    }
    for (const line of lines) {
        // 行の末尾の空白を、末尾のランから順に除く（labelLinesの行の末尾の空白の除去と同じ）。
        while (line.length) {
            const last = line[line.length - 1];
            last.text = last.text.replace(/\s+$/, '');
            if (last.text) break;
            line.pop();
        }
    }
    /** 行が空白だけか。 */
    const blank = (line: DrawioRun[]): boolean => !line.map((run) => run.text).join('').trim();
    while (lines.length && blank(lines[0])) lines.shift();
    while (lines.length && blank(lines[lines.length - 1])) lines.pop();
    return lines;
}

/**
 * HTMLでないラベルの値を行に分ける（HTMLのラベルはlabelRunsで分ける）。
 * @param value - セルの値。
 * @returns 行。各行の末尾の空白と、前後の空行は除く。
 */
function labelLines(value: string): string[] {
    const lines = value.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/\s+$/, ''));
    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines;
}

/**
 * stencil（図形の輪郭を埋め込んだ独自の形）をフリーフォームにする。
 * 輪郭は塗り・線の状態が同じ間を1つの図形にまとめ、色が変わるごとに図形を分けてグループにする（Excelの図形は1色ずつのため）。
 * @param cell - 頂点。
 * @param encoded - stencil(...)の中身（圧縮したXML）。
 * @param box - 枠。
 * @param paint - セルの塗りと線（stencilの既定の色）。
 * @param text - 図形の中の文字（最後の図形に入れる）。
 * @param rotation - 回転（度）。
 * @param context - ページの状態（近似した内容の記録先・展開量の残り）。
 * @returns 図形、または色ごとの図形のグループ。
 * @throws Error - stencilを展開・解析できない場合。
 */
function stencilItems(
    cell: DrawioCell, encoded: string, box: DrawioRect, paint: DrawioPaint, text: DrawioText | undefined,
    rotation: number, context: PageContext
): DrawioItem[] {
    const notes = context.notes;
    const root = parseXml(inflateDrawioText(encoded, context.budget));
    const width = Number(root.attributes.w) || box.width || 1;
    const height = Number(root.attributes.h) || box.height || 1;
    let frame = box;
    if (root.attributes.aspect === 'fixed') {
        const scale = Math.min(box.width / width, box.height / height);
        frame = { x: box.x + (box.width - width * scale) / 2, y: box.y + (box.height - height * scale) / 2, width: width * scale, height: height * scale };
    }
    const runs = readStencil(root, paint, notes);
    if (!runs.length) {
        return [{ type: 'shape', cellId: cell.id, box, rotation, geometry: { type: 'preset', name: 'rect' }, paint, text }];
    }
    const shapes: DrawioShape[] = runs.map((run, index) => ({
        type: 'shape', cellId: index === 0 ? cell.id : undefined, box: frame, rotation,
        geometry: { type: 'custom', width, height, paths: run.paths }, paint: run.paint,
        text: index === runs.length - 1 ? text : undefined
    }));
    if (shapes.length === 1) return shapes;
    // グループは接続先にならないため、接続の参照先は最初の図形（外形）に残す。
    return [{ type: 'group', box: frame, items: shapes }];
}

/** stencilの描画状態。 */
interface StencilState {
    /** 塗りの色（`RRGGBB`）。undefinedなら塗らない（noneの色）。 */
    fill?: string;
    /** 線の色（`RRGGBB`）。undefinedなら線を引かない（noneの色）。 */
    stroke?: string;
    /** 線の太さ（ピクセル、0以上）。初期値はセルのstrokeWidth、strokewidth要素で置き換わる。 */
    strokeWidth: number;
    /** 破線か。 */
    dashed: boolean;
    /** alpha要素の不透明度（0〜1）。塗りと線の両方に掛ける。 */
    alpha: number;
    /** 塗りの不透明度（0〜1）。初期値はセルの値、fillalpha要素で置き換わる。 */
    fillAlpha: number;
    /** 線の不透明度（0〜1）。初期値はセルの値、strokealpha要素で置き換わる。 */
    strokeAlpha: number;
}

/**
 * stencilの要素を順に解釈し、塗り・線の状態が同じ経路の並び（run）にする。
 * @param root - shape要素。
 * @param paint - セルの塗りと線。
 * @param notes - 描けない要素の記録先。
 * @returns 状態ごとの経路の並び。
 */
function readStencil(root: XmlElement, paint: DrawioPaint, notes: ConversionNotes): Array<{ paint: DrawioPaint; paths: DrawioSubpath[] }> {
    let state: StencilState = {
        fill: paint.fill, stroke: paint.stroke, strokeWidth: paint.strokeWidth, dashed: paint.dashed,
        alpha: 1, fillAlpha: paint.fillAlpha, strokeAlpha: paint.strokeAlpha
    };
    const stack: StencilState[] = [];
    const runs: Array<{ paint: DrawioPaint; paths: DrawioSubpath[] }> = [];
    let current: DrawioPathCommand[] = [];
    /** 今の経路を、指定の塗り・線で確定する。 */
    const emit = (fill: boolean, stroke: boolean): void => {
        if (!current.length) return;
        const runPaint: DrawioPaint = {
            fill: fill ? state.fill : undefined, fillAlpha: clamp01(state.fillAlpha * state.alpha),
            stroke: stroke ? state.stroke : undefined, strokeAlpha: clamp01(state.strokeAlpha * state.alpha),
            strokeWidth: state.strokeWidth, dashed: state.dashed
        };
        const subpath: DrawioSubpath = { commands: current, fill: fill && runPaint.fill !== undefined, stroke: stroke && runPaint.stroke !== undefined };
        current = [];
        if (!subpath.fill && !subpath.stroke) return;
        const last = runs[runs.length - 1];
        if (last && samePaint(last.paint, runPaint)) last.paths.push(subpath);
        else runs.push({ paint: runPaint, paths: [subpath] });
    };
    const sections = root.children.filter((child) => child.name === 'background' || child.name === 'foreground');
    for (const section of sections) {
        for (const element of section.children) {
            const attributes = element.attributes;
            /** 属性を数値にする。 */
            const number = (name: string, fallback = 0): number => {
                const value = Number(attributes[name]);
                return attributes[name] !== undefined && Number.isFinite(value) ? value : fallback;
            };
            switch (element.name) {
                case 'path':
                    current.push(...stencilPath(element));
                    break;
                case 'rect': {
                    const [x, y, w, h] = [number('x'), number('y'), number('w'), number('h')];
                    current.push({ type: 'M', x, y }, { type: 'L', x: x + w, y }, { type: 'L', x: x + w, y: y + h }, { type: 'L', x, y: y + h }, { type: 'Z' });
                    break;
                }
                case 'roundrect': {
                    const [x, y, w, h] = [number('x'), number('y'), number('w'), number('h')];
                    current.push(...roundRectPath(x, y, w, h, Math.min(w, h) * number('arcsize', 15) / 100));
                    break;
                }
                case 'ellipse':
                    current.push(...ellipsePath(number('x'), number('y'), number('w'), number('h')));
                    break;
                case 'fill': emit(true, false); break;
                case 'stroke': emit(false, true); break;
                case 'fillstroke': emit(true, true); break;
                case 'save': stack.push({ ...state }); break;
                case 'restore': state = stack.pop() ?? state; break;
                case 'strokecolor': state.stroke = colorOf(attributes.color, state.stroke); break;
                case 'fillcolor': state.fill = colorOf(attributes.color, state.fill); break;
                case 'strokewidth': state.strokeWidth = Math.max(0, number('width', state.strokeWidth)); break;
                case 'dashed': state.dashed = attributes.dashed === '1'; break;
                case 'alpha': state.alpha = clamp01(number('alpha', 1)); break;
                case 'fillalpha': state.fillAlpha = clamp01(number('alpha', 1)); break;
                case 'strokealpha': state.strokeAlpha = clamp01(number('alpha', 1)); break;
                case 'text': case 'image': case 'include-shape': case 'lineargradient': case 'gradient':
                    notes.stencilElements.add(element.name);
                    break;
                default:
                    // 線の端の形・結合・破線の間隔・文字の書式など、図形の輪郭と色を変えない指定は無視する。
                    break;
            }
        }
    }
    return runs;
}

/**
 * 2つの塗り・線が同じか。
 * @param left - 塗り・線。
 * @param right - 塗り・線。
 * @returns 同じならtrue。
 */
function samePaint(left: DrawioPaint, right: DrawioPaint): boolean {
    return left.fill === right.fill && left.stroke === right.stroke && left.fillAlpha === right.fillAlpha
        && left.strokeAlpha === right.strokeAlpha && left.strokeWidth === right.strokeWidth && left.dashed === right.dashed;
}

/**
 * stencilのpath要素を経路の命令にする。arcは3次ベジェ曲線へ変換する（Excelの経路にSVGの円弧がないため）。
 * @param element - path要素。
 * @returns 命令。
 */
function stencilPath(element: XmlElement): DrawioPathCommand[] {
    const commands: DrawioPathCommand[] = [];
    let point = { x: 0, y: 0 };
    let start = { x: 0, y: 0 };
    for (const child of element.children) {
        const a = child.attributes;
        /** 属性を数値にする。 */
        const n = (name: string): number => Number.isFinite(Number(a[name])) ? Number(a[name]) : 0;
        switch (child.name) {
            case 'move':
                point = start = { x: n('x'), y: n('y') };
                commands.push({ type: 'M', ...point });
                break;
            case 'line':
                point = { x: n('x'), y: n('y') };
                commands.push({ type: 'L', ...point });
                break;
            case 'quad':
                point = { x: n('x2'), y: n('y2') };
                commands.push({ type: 'Q', x1: n('x1'), y1: n('y1'), ...point });
                break;
            case 'curve':
                point = { x: n('x3'), y: n('y3') };
                commands.push({ type: 'C', x1: n('x1'), y1: n('y1'), x2: n('x2'), y2: n('y2'), ...point });
                break;
            case 'arc': {
                const end = { x: n('x'), y: n('y') };
                commands.push(...arcToCubics(point, n('rx'), n('ry'), n('x-axis-rotation'), a['large-arc-flag'] === '1', a['sweep-flag'] === '1', end));
                point = end;
                break;
            }
            case 'close':
                commands.push({ type: 'Z' });
                point = start;
                break;
            default:
                break;
        }
    }
    return commands;
}

/**
 * SVGの円弧（端点の指定）を3次ベジェ曲線の並びにする。SVG 1.1 付録F.6の中心の求め方に従い、90度以下ずつに分ける。
 * @param from - 始点。
 * @param rx - 横の半径。
 * @param ry - 縦の半径。
 * @param rotationDegrees - 楕円の傾き（度）。
 * @param largeArc - 大きい方の弧か。
 * @param sweep - 正の向き（時計回り）か。
 * @param to - 終点。
 * @returns 命令。半径が0なら直線。
 */
export function arcToCubics(
    from: DrawioPoint, rx: number, ry: number, rotationDegrees: number, largeArc: boolean, sweep: boolean, to: DrawioPoint
): DrawioPathCommand[] {
    if (from.x === to.x && from.y === to.y) return [];
    rx = Math.abs(rx);
    ry = Math.abs(ry);
    if (!rx || !ry) return [{ type: 'L', x: to.x, y: to.y }];
    const phi = rotationDegrees * Math.PI / 180;
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    const dx = (from.x - to.x) / 2;
    const dy = (from.y - to.y) / 2;
    const x1 = cos * dx + sin * dy;
    const y1 = -sin * dx + cos * dy;
    const lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
    if (lambda > 1) {
        rx *= Math.sqrt(lambda);
        ry *= Math.sqrt(lambda);
    }
    const numerator = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
    const denominator = rx * rx * y1 * y1 + ry * ry * x1 * x1;
    const coefficient = (largeArc === sweep ? -1 : 1) * Math.sqrt(Math.max(0, numerator / denominator));
    const cxPrime = coefficient * rx * y1 / ry;
    const cyPrime = -coefficient * ry * x1 / rx;
    const cx = cos * cxPrime - sin * cyPrime + (from.x + to.x) / 2;
    const cy = sin * cxPrime + cos * cyPrime + (from.y + to.y) / 2;
    /** 2つのベクトルのなす角（符号付き）。 */
    const angle = (ux: number, uy: number, vx: number, vy: number): number => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    const theta = angle(1, 0, (x1 - cxPrime) / rx, (y1 - cyPrime) / ry);
    let delta = angle((x1 - cxPrime) / rx, (y1 - cyPrime) / ry, (-x1 - cxPrime) / rx, (-y1 - cyPrime) / ry);
    if (!sweep && delta > 0) delta -= 2 * Math.PI;
    else if (sweep && delta < 0) delta += 2 * Math.PI;
    const segments = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-9));
    const step = delta / segments;
    const k = 4 / 3 * Math.tan(step / 4);
    /** 単位円上の点を楕円の点にする。 */
    const map = (ux: number, uy: number): DrawioPoint => ({ x: cx + rx * ux * cos - ry * uy * sin, y: cy + rx * ux * sin + ry * uy * cos });
    const commands: DrawioPathCommand[] = [];
    for (let index = 0; index < segments; index += 1) {
        const a = theta + index * step;
        const b = a + step;
        const c1 = map(Math.cos(a) - k * Math.sin(a), Math.sin(a) + k * Math.cos(a));
        const c2 = map(Math.cos(b) + k * Math.sin(b), Math.sin(b) - k * Math.cos(b));
        const end = index === segments - 1 ? to : map(Math.cos(b), Math.sin(b));
        commands.push({ type: 'C', x1: c1.x, y1: c1.y, x2: c2.x, y2: c2.y, x: end.x, y: end.y });
    }
    return commands;
}

/**
 * 楕円の経路（4つの3次ベジェ曲線）。
 * @param x - 左。
 * @param y - 上。
 * @param w - 幅。
 * @param h - 高さ。
 * @returns 命令。
 */
function ellipsePath(x: number, y: number, w: number, h: number): DrawioPathCommand[] {
    const k = 0.5522847498;
    const [rx, ry, cx, cy] = [w / 2, h / 2, x + w / 2, y + h / 2];
    return [
        { type: 'M', x: cx + rx, y: cy },
        { type: 'C', x1: cx + rx, y1: cy + k * ry, x2: cx + k * rx, y2: cy + ry, x: cx, y: cy + ry },
        { type: 'C', x1: cx - k * rx, y1: cy + ry, x2: cx - rx, y2: cy + k * ry, x: cx - rx, y: cy },
        { type: 'C', x1: cx - rx, y1: cy - k * ry, x2: cx - k * rx, y2: cy - ry, x: cx, y: cy - ry },
        { type: 'C', x1: cx + k * rx, y1: cy - ry, x2: cx + rx, y2: cy - k * ry, x: cx + rx, y: cy },
        { type: 'Z' }
    ];
}

/**
 * 角丸の四角形の経路（角は2次ベジェ曲線で近似）。
 * @param x - 左。
 * @param y - 上。
 * @param w - 幅。
 * @param h - 高さ。
 * @param r - 角の半径。
 * @returns 命令。
 */
function roundRectPath(x: number, y: number, w: number, h: number, r: number): DrawioPathCommand[] {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    return [
        { type: 'M', x: x + r, y },
        { type: 'L', x: x + w - r, y }, { type: 'Q', x1: x + w, y1: y, x: x + w, y: y + r },
        { type: 'L', x: x + w, y: y + h - r }, { type: 'Q', x1: x + w, y1: y + h, x: x + w - r, y: y + h },
        { type: 'L', x: x + r, y: y + h }, { type: 'Q', x1: x, y1: y + h, x, y: y + h - r },
        { type: 'L', x, y: y + r }, { type: 'Q', x1: x, y1: y, x: x + r, y },
        { type: 'Z' }
    ];
}

/**
 * 辺を線にする。ラベルがあれば文字枠を加える。
 * @param cell - 辺。
 * @param context - ページの状態。
 * @returns 線とラベル。経路を求められない辺は空。
 */
function edgeItems(cell: DrawioCell, context: PageContext): DrawioItem[] {
    const style = context.styles.get(cell)!;
    const points = edgePath(cell, context);
    if (!points) return [];
    const opacity = numberOf(style, 'opacity', 100) / 100;
    const paint: DrawioPaint = {
        stroke: colorOf(style.values.strokeColor, '000000'),
        strokeAlpha: clamp01(opacity * numberOf(style, 'strokeOpacity', 100) / 100),
        fillAlpha: 1,
        strokeWidth: Math.max(0, numberOf(style, 'strokeWidth', 1)),
        dashed: style.values.dashed === '1',
        ...dashOf(style)
    };
    const line: DrawioLine = {
        type: 'line', points, curved: style.values.curved === '1' && points.length > 2, paint,
        startArrow: arrowOf(style, 'start', context.notes),
        endArrow: arrowOf(style, 'end', context.notes)
    };
    // 経路と同じく、表示されない端点は表示される祖先へ付け替えてから接続する。
    const start = connectionAt(visibleTerminal(cell.source ? context.cells.get(cell.source) : undefined, context)?.id, points[0], context);
    const end = connectionAt(visibleTerminal(cell.target ? context.cells.get(cell.target) : undefined, context)?.id, points[points.length - 1], context);
    // 3点以上の経路は、Excelのコネクタで同じ形に描ける場合だけコネクタにして接続する（図形を動かすと線が追従する）。
    // コネクタの両端は横向きに出入りするため、接続するのは左右の接続点（1・3）の端だけにする（上下の接続点へつなぐと、
    // Excelで図形を動かしたときに縦向きにつなぎ直されて形が変わる）。接続できる端がなければ、描けない複雑な経路と同じく
    // 形を保つためフリーフォームのまま（接続なし）にする。
    /** 接続が左右の接続点（1・3）ならそのまま、上下の接続点か接続なしならundefinedを返す。 */
    const sideways = (connection: DrawioConnection | undefined): DrawioConnection | undefined =>
        connection && (connection.site === 1 || connection.site === 3) ? connection : undefined;
    const connector = points.length > 2 && (sideways(start) || sideways(end)) ? connectorOf(points, line.curved) : undefined;
    if (points.length === 2) {
        line.start = start;
        line.end = end;
    } else if (connector) {
        line.start = sideways(start);
        line.end = sideways(end);
        line.connector = connector;
    }
    const items: DrawioItem[] = [line];
    const text = textOf(cell.value, style);
    if (text && cell.geometry) {
        const at = pointAlong(points, cell.geometry.x, cell.geometry.y, cell.geometry.offset);
        items.push(labelBox(centeredBox(at, text), text, style));
    }
    return items;
}

/**
 * 辺の子のラベル（edgeLabelなどの大きさのない頂点と、相対位置でない頂点）を、辺の経路に沿った位置を中心にした文字枠にする。
 * @param cell - ラベルの頂点。
 * @param edge - 親の辺。
 * @param style - ラベルのスタイル。
 * @param context - ページの状態。
 * @returns 文字枠。経路がない・文字がない場合は空。
 */
function edgeChildLabel(cell: DrawioCell, edge: DrawioCell, style: DrawioStyle, context: PageContext): DrawioItem[] {
    const points = edgePath(edge, context);
    const text = textOf(cell.value, style);
    if (!points || !text || !cell.geometry) return [];
    const geometry = cell.geometry;
    const at = pointAlong(points, geometry.relative ? geometry.x : 0, geometry.relative ? geometry.y : 0, geometry.offset);
    const box = geometry.width > 0 && geometry.height > 0
        ? { x: at.x - geometry.width / 2, y: at.y - geometry.height / 2, width: geometry.width, height: geometry.height }
        : centeredBox(at, text);
    return [labelBox(box, text, style)];
}

/**
 * 文字の大きさを見積もり、点を中心にした枠を作る。全角文字は文字サイズ、半角文字はその0.6倍の幅と見積もる。
 * @param center - 中心。
 * @param text - 文字。
 * @returns 枠。
 */
function centeredBox(center: DrawioPoint, text: DrawioText): DrawioRect {
    const widths = text.lines.map((line) => [...line].reduce((sum, character) =>
        sum + (character.codePointAt(0)! >= 0x2E80 ? 1 : 0.6) * text.fontSize, 0));
    const width = Math.max(...widths, text.fontSize) + text.insets.left + text.insets.right + 2;
    const height = text.lines.length * text.fontSize * 1.25 + text.insets.top + text.insets.bottom;
    return { x: center.x - width / 2, y: center.y - height / 2, width, height };
}

/**
 * 経路上の点を求める。draw.ioの辺のラベルの位置（xは経路の-1〜1の相対位置、yは経路に垂直なずれ）に従う。
 * @param points - 経路。
 * @param relativeX - 経路に沿った相対位置（0が中央）。
 * @param perpendicular - 経路に垂直なずれ。
 * @param offset - 追加のずれ。
 * @returns 点。
 */
function pointAlong(points: DrawioPoint[], relativeX: number, perpendicular: number, offset: DrawioPoint | undefined): DrawioPoint {
    const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index].x, point.y - points[index].y));
    const total = lengths.reduce((sum, length) => sum + length, 0);
    let distance = Math.min(1, Math.max(0, (relativeX + 1) / 2)) * total;
    let index = 0;
    while (index < lengths.length - 1 && distance > lengths[index]) {
        distance -= lengths[index];
        index += 1;
    }
    const a = points[index];
    const b = points[index + 1] ?? a;
    const length = lengths[index] || 1;
    const t = lengths[index] ? distance / length : 0;
    // draw.ioのmxGraphView.getPointと同じ向き（進行方向の左手、画面では右向きの線の上側が正）。
    const nx = (b.y - a.y) / length;
    const ny = -(b.x - a.x) / length;
    return {
        x: a.x + (b.x - a.x) * t + nx * perpendicular + (offset?.x ?? 0),
        y: a.y + (b.y - a.y) * t + ny * perpendicular + (offset?.y ?? 0)
    };
}

/**
 * 辺の経路を求める（結果は覚えておく）。
 * 端点は、端点のセルがあれば接続位置（exitX/entryXなど）か、次の点へ向かう線と図形の外周の交点にする。
 * 直交の経路（orthogonalEdgeStyleなど）で経由点がなければ、図形の位置から折れ線を作る。
 * 端点のセルがあるのに表示される端点がない（非表示のグループの中など）辺は、draw.ioと同じく描かない。
 * @param cell - 辺。
 * @param context - ページの状態。
 * @returns 経路（2点以上）。端点を決められない・描かない辺はundefined。
 */
function edgePath(cell: DrawioCell, context: PageContext): DrawioPoint[] | undefined {
    if (context.paths.has(cell.id)) return context.paths.get(cell.id);
    context.paths.set(cell.id, undefined);
    const style = context.styles.get(cell)!;
    const geometry = cell.geometry;
    const origin = originOf(cell, context);
    /** 辺の座標を絶対座標にする。 */
    const absolute = (point: DrawioPoint): DrawioPoint => ({ x: origin.x + point.x, y: origin.y + point.y });
    const waypoints = (geometry?.points ?? []).map(absolute);
    const sourceRef = cell.source ? context.cells.get(cell.source) : undefined;
    const targetRef = cell.target ? context.cells.get(cell.target) : undefined;
    const sourceCell = visibleTerminal(sourceRef, context);
    const targetCell = visibleTerminal(targetRef, context);
    // draw.io（mxGraphView.updateEdgeState）は、端点のセルがあるのに表示される端点がない辺を描かない。
    // 保存された端点の座標（sourcePoint・targetPoint）へ線を引くと、draw.ioにない線ができるため、描かない。
    if ((sourceRef && !sourceCell) || (targetRef && !targetCell)) return undefined;
    const source = terminalOf(sourceCell, context);
    const target = terminalOf(targetCell, context);
    const sourceFixed = source ? constraintPoint(source, style, 'exit') : geometry?.sourcePoint && absolute(geometry.sourcePoint);
    const targetFixed = target ? constraintPoint(target, style, 'entry') : geometry?.targetPoint && absolute(geometry.targetPoint);
    const orthogonal = /^(?:orthogonalEdgeStyle|elbowEdgeStyle|entityRelationEdgeStyle|segmentEdgeStyle|isometricEdgeStyle)$/.test(style.values.edgeStyle ?? '');
    let points: DrawioPoint[] | undefined;
    if (orthogonal && !waypoints.length && source && target) {
        points = orthogonalRoute(source, target, style);
    } else {
        const first = sourceFixed ?? (source && perimeterToward(source, waypoints[0] ?? targetFixed ?? center(target?.box)));
        const last = targetFixed ?? (target && perimeterToward(target, waypoints[waypoints.length - 1] ?? first ?? center(source?.box)));
        if (first && last) {
            points = [first, ...waypoints, last];
            if (orthogonal) points = squareCorners(points);
        }
    }
    if (points) {
        points = style.values.curved === '1' ? dropDuplicates(points) : simplify(points);
        if (points.length < 2) points = undefined;
    }
    context.paths.set(cell.id, points);
    return points;
}

/** 辺の端点のセル（頂点の枠と外周の形）。 */
interface Terminal {
    /** 端点として描くセル（表示される祖先へ付け替えた後）。 */
    cell: DrawioCell;
    /** セルの絶対位置の枠（モデル座標）。 */
    box: DrawioRect;
    /** 外周の形。 */
    perimeter: 'rect' | 'ellipse' | 'rhombus';
}

/**
 * 辺の端点として描くセルを決める。draw.ioのmxGraphView.getVisibleTerminalと同じ規則で、端点から祖先へたどり、
 * 候補（最初は端点）が非表示ならそのときの祖先へ、祖先が折りたたまれていればその祖先へ候補を移す。
 * 候補がレイヤー・ルートになれば端点なし。候補自身は表示でも、その祖先が非表示（非表示のグループの中など）なら
 * draw.ioは辺を端点のセルへ描けないため、端点なしとする。端点のセルがあるのに端点なしになった辺は、
 * draw.ioと同じく描かない（edgePathがundefinedを返す）。
 * @param cell - 辺のsource・targetのセル。
 * @param context - ページの状態。
 * @returns 端点として描くセル。なければundefined。
 */
function visibleTerminal(cell: DrawioCell | undefined, context: PageContext): DrawioCell | undefined {
    if (!cell) return undefined;
    // getVisibleTerminalの候補は、候補が非表示なら親へ、候補の祖先が折りたたまれていればその祖先へ移る。移った先からの
    // 判定は、そのセルを端点として最初から判定した結果と同じになるため、たどったセルごとに結果を覚えて使い回す。
    const path: DrawioCell[] = [];
    const onPath = new Set<DrawioCell>();
    let result: DrawioCell | null | undefined;
    for (let best: DrawioCell | undefined = cell; ;) {
        if (!best) {
            result = null;
            break;
        }
        const known = context.terminals.get(best);
        if (known !== undefined) {
            result = known;
            break;
        }
        if (onPath.has(best)) {
            // 親の参照が循環する。
            result = null;
            break;
        }
        path.push(best);
        onPath.add(best);
        const parent: DrawioCell | undefined = best.parent ? context.cells.get(best.parent) : undefined;
        if (!best.visible) {
            best = parent;
            continue;
        }
        const collapsed = collapsedAncestorOf(best, context);
        if (collapsed) {
            best = collapsed;
            continue;
        }
        // 親のないセルはルート、親がルートのセルはレイヤー。どちらも端点にならない。祖先が非表示なら描けない。
        result = parent?.parent && isShown(best, context) ? best : null;
        break;
    }
    for (const visited of path) context.terminals.set(visited, result);
    return result ?? undefined;
}

/**
 * セルの祖先のうち、最も近い折りたたまれたセルを求める（結果は覚えておき、各セルを1回だけ調べる）。
 * @param cell - セル。
 * @param context - ページの状態。
 * @returns 折りたたまれた祖先。ない・親の参照が循環する場合はnull。
 */
function collapsedAncestorOf(cell: DrawioCell, context: PageContext): DrawioCell | null {
    const chain: DrawioCell[] = [];
    const onChain = new Set<DrawioCell>();
    let result: DrawioCell | null = null;
    for (let current: DrawioCell = cell; ;) {
        const known = context.collapsedAncestors.get(current);
        if (known !== undefined) {
            result = known;
            break;
        }
        if (onChain.has(current)) break;
        chain.push(current);
        onChain.add(current);
        const parent = current.parent ? context.cells.get(current.parent) : undefined;
        if (!parent) break;
        if (parent.collapsed) {
            result = parent;
            break;
        }
        current = parent;
    }
    // 途中のセルの親は折りたたまれていないため、どれも同じ祖先にたどり着く。
    for (const visited of chain) context.collapsedAncestors.set(visited, result);
    return result;
}

/**
 * 端点のセルを求める。
 * @param cell - 端点のセル。
 * @param context - ページの状態。
 * @returns 端点。頂点でない・位置がない場合はundefined。
 */
function terminalOf(cell: DrawioCell | undefined, context: PageContext): Terminal | undefined {
    if (!cell?.vertex) return undefined;
    const box = vertexBox(cell, context);
    if (!box) return undefined;
    const style = context.styles.get(cell)!;
    const shape = shapeNameOf(style);
    const perimeter = style.values.perimeter === 'ellipsePerimeter' || /ellipse|start_[12]|on-page_reference/i.test(shape) ? 'ellipse'
        : style.values.perimeter === 'rhombusPerimeter' || /rhombus|decision/i.test(shape) ? 'rhombus' : 'rect';
    return { cell, box, perimeter };
}

/**
 * 枠の中心。
 * @param box - 枠。
 * @returns 中心。枠がなければundefined。
 */
function center(box: DrawioRect | undefined): DrawioPoint | undefined {
    return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * 接続位置（exitX・exitY・exitDx・exitDy、entry…）の点を求める。perimeterが0でなければ外周へ写す。
 * @param terminal - 端点。
 * @param style - 辺のスタイル。
 * @param prefix - exit（始点）かentry（終点）か。
 * @returns 点。接続位置の指定がなければundefined。
 */
function constraintPoint(terminal: Terminal, style: DrawioStyle, prefix: 'exit' | 'entry'): DrawioPoint | undefined {
    if (style.values[`${prefix}X`] === undefined || style.values[`${prefix}Y`] === undefined) return undefined;
    const { box } = terminal;
    const point = {
        x: box.x + numberOf(style, `${prefix}X`, 0.5) * box.width + numberOf(style, `${prefix}Dx`, 0),
        y: box.y + numberOf(style, `${prefix}Y`, 0.5) * box.height + numberOf(style, `${prefix}Dy`, 0)
    };
    if (style.values[`${prefix}Perimeter`] === '0' || terminal.perimeter === 'rect') return point;
    return perimeterToward(terminal, point) ?? point;
}

/**
 * 図形の中心から指定の点へ向かう線と、図形の外周の交点。
 * @param terminal - 端点。
 * @param toward - 向かう点。
 * @returns 交点。向かう点がない・中心と同じ場合は中心。
 */
function perimeterToward(terminal: Terminal, toward: DrawioPoint | undefined): DrawioPoint | undefined {
    const c = center(terminal.box)!;
    if (!toward) return c;
    const dx = toward.x - c.x;
    const dy = toward.y - c.y;
    if (!dx && !dy) return c;
    const hw = terminal.box.width / 2 || 1e-9;
    const hh = terminal.box.height / 2 || 1e-9;
    let t: number;
    if (terminal.perimeter === 'ellipse') t = 1 / Math.hypot(dx / hw, dy / hh);
    else if (terminal.perimeter === 'rhombus') t = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
    else t = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
    return { x: c.x + dx * t, y: c.y + dy * t };
}

/**
 * 経由点のない直交の経路を作る。接続位置の指定があればその辺から出入りし、なければ図形の位置関係から向きを決める。
 * draw.ioの自動の経路の近似で、同じ形になるとは限らない。
 * @param source - 始点のセル。
 * @param target - 終点のセル。
 * @param style - 辺のスタイル。
 * @returns 経路。
 */
function orthogonalRoute(source: Terminal, target: Terminal, style: DrawioStyle): DrawioPoint[] {
    const s = source.box;
    const t = target.box;
    const start = constraintPoint(source, style, 'exit');
    const end = constraintPoint(target, style, 'entry');
    if (!start || !end) {
        const overlapLeft = Math.max(s.x, t.x);
        const overlapRight = Math.min(s.x + s.width, t.x + t.width);
        const overlapTop = Math.max(s.y, t.y);
        const overlapBottom = Math.min(s.y + s.height, t.y + t.height);
        const verticalFirst = style.values.elbow === 'vertical';
        if (overlapRight > overlapLeft && !(overlapBottom > overlapTop)) {
            const x = (overlapLeft + overlapRight) / 2;
            return t.y > s.y ? [{ x, y: s.y + s.height }, { x, y: t.y }] : [{ x, y: s.y }, { x, y: t.y + t.height }];
        }
        if (overlapBottom > overlapTop && !(overlapRight > overlapLeft)) {
            const y = (overlapTop + overlapBottom) / 2;
            return t.x > s.x ? [{ x: s.x + s.width, y }, { x: t.x, y }] : [{ x: s.x, y }, { x: t.x + t.width, y }];
        }
        const sc = center(s)!;
        const tc = center(t)!;
        if (verticalFirst) {
            const from = { x: sc.x, y: tc.y > sc.y ? s.y + s.height : s.y };
            const to = { x: tc.x, y: tc.y > sc.y ? t.y : t.y + t.height };
            const middle = (from.y + to.y) / 2;
            return [from, { x: from.x, y: middle }, { x: to.x, y: middle }, to];
        }
        const from = { x: tc.x > sc.x ? s.x + s.width : s.x, y: sc.y };
        const to = { x: tc.x > sc.x ? t.x : t.x + t.width, y: tc.y };
        const middle = (from.x + to.x) / 2;
        return [from, { x: middle, y: from.y }, { x: middle, y: to.y }, to];
    }
    const startHorizontal = sideIsHorizontal(source.box, start);
    const endHorizontal = sideIsHorizontal(target.box, end);
    if (startHorizontal && endHorizontal) {
        const middle = (start.x + end.x) / 2;
        return [start, { x: middle, y: start.y }, { x: middle, y: end.y }, end];
    }
    if (!startHorizontal && !endHorizontal) {
        const middle = (start.y + end.y) / 2;
        return [start, { x: start.x, y: middle }, { x: end.x, y: middle }, end];
    }
    return startHorizontal ? [start, { x: end.x, y: start.y }, end] : [start, { x: start.x, y: end.y }, end];
}

/**
 * 接続点が図形の左右の辺にあるか（横に出入りするか）。
 * @param box - 図形の枠。
 * @param point - 接続点。
 * @returns 左右の辺に近ければtrue。
 */
function sideIsHorizontal(box: DrawioRect, point: DrawioPoint): boolean {
    const horizontal = Math.min(Math.abs(point.x - box.x), Math.abs(point.x - box.x - box.width)) / (box.width || 1);
    const vertical = Math.min(Math.abs(point.y - box.y), Math.abs(point.y - box.y - box.height)) / (box.height || 1);
    return horizontal <= vertical;
}

/**
 * 経由点を持つ直交の経路で、斜めの区間に角を足して縦横の線にする（横を先に進む）。
 * @param points - 経路。
 * @returns 縦横の線だけの経路。
 */
function squareCorners(points: DrawioPoint[]): DrawioPoint[] {
    const result: DrawioPoint[] = [points[0]];
    for (const point of points.slice(1)) {
        const previous = result[result.length - 1];
        if (Math.abs(previous.x - point.x) > 0.01 && Math.abs(previous.y - point.y) > 0.01) result.push({ x: point.x, y: previous.y });
        result.push(point);
    }
    return result;
}

/**
 * 同じ位置の連続した点を除く。
 * @param points - 経路。
 * @returns 除いた経路。
 */
function dropDuplicates(points: DrawioPoint[]): DrawioPoint[] {
    return points.filter((point, index) => index === 0 || Math.hypot(point.x - points[index - 1].x, point.y - points[index - 1].y) > 0.01);
}

/**
 * 同じ位置の点と、一直線上で前後の間にある点を除く。Mermaidから作った図は矢印の根元に経由点を置くため、
 * 除くことで直線の辺をExcelのコネクタ（図形に接続する直線）にできる。
 * @param points - 経路。
 * @returns 簡単にした経路。
 */
function simplify(points: DrawioPoint[]): DrawioPoint[] {
    const result: DrawioPoint[] = [];
    for (const point of dropDuplicates(points)) {
        while (result.length >= 2) {
            const a = result[result.length - 2];
            const b = result[result.length - 1];
            const cross = (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
            const length = Math.hypot(point.x - a.x, point.y - a.y) || 1;
            const between = (b.x - a.x) * (point.x - b.x) + (b.y - a.y) * (point.y - b.y) >= 0;
            if (Math.abs(cross) / length < 0.05 && between) result.pop();
            else break;
        }
        result.push(point);
    }
    return result;
}

/**
 * 線の端の矢印を求める。
 * @param style - 辺のスタイル。
 * @param end - start（始点）かend（終点）か。
 * @param notes - Excelにない矢印の記録先。
 * @returns 矢印。なし・Excelにない矢印ならundefined。
 */
function arrowOf(style: DrawioStyle, end: 'start' | 'end', notes: ConversionNotes): DrawioArrow | undefined {
    const name = style.values[`${end}Arrow`] ?? (end === 'end' ? 'classic' : 'none');
    if (!name || name === 'none') return undefined;
    const type = own(ARROWS, name);
    if (!type) {
        notes.arrows.add(name);
        return undefined;
    }
    // Excelの矢印の端（三角・丸・ひし形）は塗りつぶしだけで、白抜きにできない。塗りなしの指定は塗りつぶしで描き、警告にする。
    if (style.values[`${end}Fill`] === '0' && type !== 'arrow') notes.hollowArrows.add(name);
    const size = numberOf(style, `${end}Size`, 6);
    return { type, size: size <= 4 ? 'sm' : size <= 8 ? 'med' : 'lg' };
}

/**
 * 線の端点が、端点のセルの図形の接続点の近く（SITE_TOLERANCE以内）にあれば接続を返す。接続はExcelの四角形・角丸四角形・
 * ひし形の4つの接続点（0上・1左・2下・3右。四角形は辺の中点、ひし形は頂点）だけを使い、回転した図形・stencilには付けない
 * （接続点の位置が一致しないため）。接続点から離れた端点（辺の中点以外から出る線、輪郭の外から出る線）は接続しない。
 * Excelで図形を動かしたときに線の端が接続点へ引き直されて、図と違う形になるため。
 * @param cellId - 端点のセルのID。
 * @param point - 線の端点。
 * @param context - ページの状態。
 * @returns 接続。なければundefined。
 */
function connectionAt(cellId: string | undefined, point: DrawioPoint, context: PageContext): DrawioConnection | undefined {
    const cell = cellId ? context.cells.get(cellId) : undefined;
    if (!cell?.vertex) return undefined;
    const style = context.styles.get(cell)!;
    const preset = own(PRESETS, shapeNameOf(style))?.name;
    if ((preset !== 'rect' && preset !== 'diamond') || numberOf(style, 'rotation', 0) !== 0) return undefined;
    const box = vertexBox(cell, context);
    if (!box) return undefined;
    const sites = [
        { x: box.x + box.width / 2, y: box.y }, { x: box.x, y: box.y + box.height / 2 },
        { x: box.x + box.width / 2, y: box.y + box.height }, { x: box.x + box.width, y: box.y + box.height / 2 }
    ];
    const site = sites.findIndex((candidate) => Math.hypot(candidate.x - point.x, candidate.y - point.y) <= SITE_TOLERANCE);
    return site >= 0 ? { cellId: cell.id, site } : undefined;
}

/**
 * 3点以上の経路を、Excelのコネクタ（Z字の折れ線・S字の曲線）で表す形を求める。
 * 使うのは、LibreOffice Calcでも標準図形の形どおりに描かれる組み合わせだけにする。Calcはコネクタの形（preset）に従わず、
 * 枠の縦横比から出入りの向きを決めて描くため、次の場合だけコネクタにし、それ以外はundefined（呼び出し側がフリーフォームにする）:
 *   - 経路の枠が横に長い（横の差 > 縦の差）。縦に長い枠のZ字・S字は、Calcでは縦向きに出入りする形に崩れる。
 *   - 始めと終わりの区間がどちらも横向きで、始点から終点へ向かう向き。L字（bentConnector2・curvedConnector2）は
 *     Calcでは枠の縦横比によらず崩れるため使わない。回転（rot）もCalcが無視するため使わない。
 * 折れ線は縦横の区間だけで、同じ向きの区間をまとめて3区間（横・縦・横）になり、中央の縦の区間が枠の中央にある場合
 * （CalcはZ字の中央の区間の位置adj1を読まないため。MIDDLE_TOLERANCEを参照）。曲線は、点が横・縦とも一方向にだけ
 * 進む（単調な）場合。向きは反転（flipH・flipV）で表す。
 * @param points - 経路（3点以上）。
 * @param curved - 曲線か。
 * @returns コネクタの形。表せない経路ならundefined。
 */
function connectorOf(points: DrawioPoint[], curved: boolean): DrawioConnectorShape | undefined {
    const path = points.filter((point, index) => !index || Math.hypot(point.x - points[index - 1].x, point.y - points[index - 1].y) > 0.01);
    if (path.length < 3) return undefined;
    const first = path[0];
    const last = path[path.length - 1];
    const dx = last.x - first.x;
    const dy = last.y - first.y;
    if (Math.abs(dy) < 0.5 || !(Math.abs(dx) > Math.abs(dy))) return undefined;
    /** 向きを主な軸の単位ベクトルにする。 */
    const axis = (from: DrawioPoint, to: DrawioPoint): DrawioPoint => Math.abs(to.x - from.x) >= Math.abs(to.y - from.y)
        ? { x: Math.sign(to.x - from.x), y: 0 } : { x: 0, y: Math.sign(to.y - from.y) };
    const startDirection = axis(path[0], path[1]);
    const endDirection = axis(path[path.length - 2], last);
    // 反転の前の形は、枠の左上から右向きに出て右下に右向きで着く。反転で表せるのは、両端とも始点から終点への横向きの場合。
    const forward = Math.sign(dx);
    if (startDirection.y !== 0 || endDirection.y !== 0 || startDirection.x !== forward || endDirection.x !== forward) return undefined;
    let middle = 0.5;
    if (curved) {
        const monotone = path.every((point, index) => !index
            || ((point.x - path[index - 1].x) * dx >= -0.01 && (point.y - path[index - 1].y) * dy >= -0.01));
        if (!monotone) return undefined;
    } else {
        // 縦横の区間だけにし、同じ向きに続く点をまとめる。
        const corners: DrawioPoint[] = [path[0]];
        for (let index = 1; index < path.length; index += 1) {
            const point = path[index];
            const previous = corners[corners.length - 1];
            if (Math.abs(point.x - previous.x) > 0.01 && Math.abs(point.y - previous.y) > 0.01) return undefined;
            if (corners.length >= 2) {
                const before = corners[corners.length - 2];
                const sameDirection = (Math.abs(before.x - previous.x) <= 0.01 && Math.abs(previous.x - point.x) <= 0.01)
                    || (Math.abs(before.y - previous.y) <= 0.01 && Math.abs(previous.y - point.y) <= 0.01);
                if (sameDirection) corners[corners.length - 1] = point;
                else corners.push(point);
            } else {
                corners.push(point);
            }
        }
        // 横・縦・横の3区間だけ。両端の区間が横向きなので、4点なら中央の区間は縦になる。
        if (corners.length !== 4) return undefined;
        middle = (corners[1].x - first.x) / dx;
        // CalcはZ字の中央の区間の位置（adj1）を読まず、常に枠の中央に描く。中央からずれた経路をコネクタにすると、Calcでは
        // 線が図形の上を通るなど元の図と違う形になるため、中央（50%）から許容差を超えてずれる経路はフリーフォームにする。
        if (!(Math.abs(middle - 0.5) <= MIDDLE_TOLERANCE)) return undefined;
    }
    return {
        preset: curved ? 'curvedConnector3' : 'bentConnector3',
        flipH: dx < 0,
        flipV: dy < 0,
        box: { x: Math.min(first.x, last.x), y: Math.min(first.y, last.y), width: Math.abs(dx), height: Math.abs(dy) },
        adjust: Math.round(middle * 100000)
    };
}

/**
 * 書き出す前に、座標・寸法・線の太さ・回転・文字の余白が有限で、座標と寸法（SVGの寸法viewSizeを含む）がMAX_COORDINATEの
 * 範囲にあるかを確かめる。
 * 細工した図・壊れた図の値（負の幅、巨大な座標、指数表記になる値）をそのまま書くとExcelがファイルを開けなくなるため、
 * 外れていれば例外にして、呼び出し側で図を画像へ戻す。フリーフォームの経路は、書き出し時に図形の枠へ伸縮した後の
 * 座標で確かめる（stencilの宣言の幅・高さが極小だと伸縮後に巨大になるため）。線の太さ・回転・文字の余白の上限は、
 * 図を画像へ戻すほどの問題ではないため、ここでは有限で0以上かだけを見て、書き出し側（drawioXml.ts）でスキーマの範囲へ丸める。
 * ただし外接枠（bounds）には線の太さの半分を含めるため、線の太さが「上限（10万ピクセル）−図の大きさ」程度を超えると、
 * 外接枠が範囲を超えて画像へ戻る。座標の範囲は、原点から遠い図をnearOriginで原点の近くへ移した後の値で確かめる。
 * @param drawing - 変換した図。
 * @param app - 例外の文言に書く、図形を描くアプリの名前。
 * @throws Error - 範囲外の値がある場合。
 */
function validateDrawing(drawing: DrawioDrawing, app: 'Excel' | 'Word'): void {
    /** 座標が有限で上限内か。 */
    const coordinate = (value: number): boolean => Number.isFinite(value) && Math.abs(value) <= MAX_COORDINATE;
    /** 寸法が0以上で上限内か。 */
    const size = (value: number): boolean => coordinate(value) && value >= 0;
    /** 塗り・線の値が範囲内か。 */
    const paintOk = (paint: DrawioPaint): boolean => Number.isFinite(paint.strokeWidth) && paint.strokeWidth >= 0;
    /** 矩形が範囲内か。 */
    const rectOk = (box: DrawioRect): boolean => coordinate(box.x) && coordinate(box.y) && size(box.width) && size(box.height);
    /** 経路の命令の座標が範囲内か。 */
    const commandOk = (command: DrawioPathCommand): boolean => Object.entries(command).every(([key, value]) => key === 'type' || coordinate(value as number));
    /** 要素が範囲内か。 */
    const itemOk = (item: DrawioItem): boolean => {
        if (item.type === 'group') return rectOk(item.box) && item.items.every(itemOk);
        if (item.type === 'line') {
            return paintOk(item.paint) && item.points.every((point) => coordinate(point.x) && coordinate(point.y))
                && (!item.connector || (rectOk(item.connector.box) && Number.isFinite(item.connector.adjust)));
        }
        if (!rectOk(item.box) || !paintOk(item.paint) || !Number.isFinite(item.rotation)) return false;
        if (item.text && !(Number.isFinite(item.text.fontSize) && Object.values(item.text.insets).every((inset) => Number.isFinite(inset) && inset >= 0))) return false;
        if (item.geometry.type === 'preset') return Object.values(item.geometry.adjust ?? {}).every(Number.isFinite);
        // 経路の座標は書き出し時に「座標 / 経路の幅 × 図形の幅」へ伸縮される。stencilの宣言の幅・高さが極小だと
        // 伸縮後の座標が巨大になるため、伸縮後（図形の枠のピクセル）で範囲を確かめる。
        // 倍率は書き出し（drawioXml.tsのcustomGeometryXml）と同じ式にする。図形の枠が0でも経路の幅は1EMUになるため。
        const { width, height, paths } = item.geometry;
        if (!(size(width) && size(height) && width > 0 && height > 0)) return false;
        const scaleX = Math.max(1, Math.round(item.box.width * EMU_PER_PIXEL)) / EMU_PER_PIXEL / width;
        const scaleY = Math.max(1, Math.round(item.box.height * EMU_PER_PIXEL)) / EMU_PER_PIXEL / height;
        return paths.every((path) => path.commands.every((command) => commandOk(command) && Object.entries(command)
            .every(([key, value]) => key === 'type' || coordinate((value as number) * (/^x/.test(key) ? scaleX : scaleY)))));
    };
    // SVGの寸法（viewBox）は図を画像の枠へ収める縮尺を決める。極端に大きいと図形が1EMU未満に縮んで編集できなくなるため、
    // 図の要素と同じ範囲に収まらなければ画像へ戻す。
    const viewOk = !drawing.viewSize || (size(drawing.viewSize.width) && size(drawing.viewSize.height));
    if (!viewOk || !rectOk(drawing.bounds) || !drawing.items.every(itemOk)) {
        throw new Error(`the diagram has coordinates, sizes, or line widths outside the range ${app} accepts`);
    }
}

/**
 * 原点から遠い図を、外接枠の左上が原点になるよう整数ピクセルだけ平行移動する。シート上の位置は外接枠を基準に画像の枠へ
 * 写して決める（drawioXml.ts）ため、移しても見た目は変わらない（stencilのまとまりの子の座標空間だけが移る）。
 * 範囲の検査（MAX_COORDINATE）が図の大きさだけで決まるようにするため。外接枠が上限の内側にある通常の図は、出力を変えないよう移さない。
 * @param drawing - 変換した図。
 * @returns 移した図。移す必要がなければ同じ図。外接枠が有限でなければ移さない（検査で画像へ戻る）。
 */
function nearOrigin(drawing: DrawioDrawing): DrawioDrawing {
    const { bounds } = drawing;
    /** 座標がMAX_COORDINATEの範囲の内側か。 */
    const inside = (value: number): boolean => Math.abs(value) <= MAX_COORDINATE;
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return drawing;
    if (inside(bounds.x) && inside(bounds.y) && inside(bounds.x + bounds.width) && inside(bounds.y + bounds.height)) return drawing;
    const dx = -Math.round(bounds.x);
    const dy = -Math.round(bounds.y);
    /** 矩形を移す。 */
    const move = (box: DrawioRect): DrawioRect => ({ ...box, x: box.x + dx, y: box.y + dy });
    /** 要素を移す（図形・まとまりは枠、線は経路の点。フリーフォームの輪郭は図形の枠に対する座標なので変えない）。 */
    const shift = (item: DrawioItem): DrawioItem => {
        if (item.type === 'line') {
            return {
                ...item, points: item.points.map((point) => ({ x: point.x + dx, y: point.y + dy })),
                ...(item.connector ? { connector: { ...item.connector, box: move(item.connector.box) } } : {})
            };
        }
        if (item.type === 'group') return { ...item, box: move(item.box), items: item.items.map((child) => shift(child) as DrawioShape) };
        return { ...item, box: move(item.box) };
    };
    return { ...drawing, bounds: move(bounds), items: drawing.items.map(shift) };
}

/**
 * 要素全体の範囲を求める（線の太さの半分を含む）。
 * @param items - 要素。
 * @returns 範囲。要素がなければ原点の空の矩形。
 */
function boundsOf(items: DrawioItem[]): DrawioRect {
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    /** 矩形を範囲に含める。 */
    const include = (x: number, y: number, width: number, height: number, margin: number): void => {
        left = Math.min(left, x - margin);
        top = Math.min(top, y - margin);
        right = Math.max(right, x + width + margin);
        bottom = Math.max(bottom, y + height + margin);
    };
    /** 要素を範囲に含める。 */
    const visit = (item: DrawioItem): void => {
        if (item.type === 'group') item.items.forEach(visit);
        else if (item.type === 'line') item.points.forEach((point) => include(point.x, point.y, 0, 0, item.paint.strokeWidth / 2));
        else include(item.box.x, item.box.y, item.box.width, item.box.height, item.paint.stroke ? item.paint.strokeWidth / 2 : 0);
    };
    items.forEach(visit);
    return Number.isFinite(left) ? { x: left, y: top, width: right - left, height: bottom - top } : { x: 0, y: 0, width: 0, height: 0 };
}
