/**
 * @fileoverview draw.ioのSVG（*.drawio.svg）から、埋め込まれた図のモデル（mxGraphModel）を取り出す。実行境界: Node（CLI）。
 *
 * draw.ioはSVGのルート要素の`content`属性に、図のファイル（mxfile）をXMLの属性値としてエスケープして保持する。
 * 各ページ（diagram）は、XMLのまま入っているか、`encodeURIComponent`→raw deflate→Base64で圧縮されている。
 * ここではXMLの構文だけを扱う最小の解析器でモデルを読み、セル（mxCell）の一覧へ平らにする。描画の解釈は drawio.ts が行う。
 *
 * 不変条件: 外部のファイル・ネットワークを読まない（DOCTYPE・外部実体は解釈しない）。展開後の大きさに上限を設け、
 * 圧縮爆弾で処理が止まらないようにする。解析できない入力は例外にし、呼び出し側が画像へ戻す。
 */
import { inflateRawSync } from 'node:zlib';

/** XMLの要素。属性値と文字列は文字参照を戻した値。 */
export interface XmlElement {
    /** 要素名（名前空間の接頭辞を含む）。 */
    name: string;
    /** 属性。 */
    attributes: Record<string, string>;
    /** 子要素。文書の順。 */
    children: XmlElement[];
    /** 直下の文字列（CDATAを含む）を連結した値。 */
    text: string;
}

/** 図のモデルの点（モデル座標、CSSピクセル相当）。 */
export interface DrawioPoint {
    /** 横の位置。 */
    x: number;
    /** 縦の位置（下向きが正）。 */
    y: number;
}

/** セルの位置と寸法（mxGeometry）。 */
export interface DrawioGeometry {
    /** 左端（relativeなら相対値）。省略時は0。 */
    x: number;
    /** 上端（relativeなら相対値。辺のラベルでは線からの垂直のずれ）。省略時は0。 */
    y: number;
    /** 幅。省略時は0。 */
    width: number;
    /** 高さ。省略時は0。 */
    height: number;
    /** trueなら、x・yは親（辺のラベルなら辺の経路、頂点なら親の寸法）に対する相対値。 */
    relative: boolean;
    /** 辺の始点（端点のセルがないときに使う）。 */
    sourcePoint?: DrawioPoint;
    /** 辺の終点。 */
    targetPoint?: DrawioPoint;
    /** 辺の経由点。 */
    points: DrawioPoint[];
    /** ラベルなどの追加のずれ。 */
    offset?: DrawioPoint;
}

/** 図のセル（mxCell。UserObject・objectで包まれた場合はその属性を合わせたもの）。 */
export interface DrawioCell {
    /** セルのID（UserObjectで包まれた場合はその要素のid）。 */
    id: string;
    /** 親のセルのID。ルートのセルにはない。 */
    parent?: string;
    /** ラベル（valueまたはUserObjectのlabel）。 */
    value: string;
    /** スタイル文字列（`key=value;`の並び）。 */
    style: string;
    /** vertex="1"（頂点）ならtrue。 */
    vertex: boolean;
    /** edge="1"（辺）ならtrue。 */
    edge: boolean;
    /** 辺の始点のセルのID。 */
    source?: string;
    /** 辺の終点のセルのID。 */
    target?: string;
    /** visible="0"ならfalse。 */
    visible: boolean;
    /** collapsed="1"（折りたたまれたコンテナ）ならtrue。子は描かない。 */
    collapsed: boolean;
    /** 位置と寸法（mxGeometry）。ないセルもある（レイヤーなど）。 */
    geometry?: DrawioGeometry;
}

/** 1ページ分の図。 */
export interface DrawioPage {
    /** ページ名（警告にだけ使う）。 */
    name: string;
    /** 文書の順のセル。 */
    cells: DrawioCell[];
}

/** SVGから読んだ図とSVGの表示寸法。 */
export interface DrawioSource {
    /** 図のページ。1つ以上。 */
    pages: DrawioPage[];
    /** SVGの固有の幅・高さ（viewBox、なければwidth・height属性）。読めなければundefined。 */
    viewSize?: { width: number; height: number };
}

/** 1つの図（全ページ・全stencil）で展開してよい合計の上限（バイト）。通常の図は数百KBで、これを超える入力は圧縮爆弾として扱う。 */
const MAX_INFLATED_BYTES = 32 * 1024 * 1024;
/** 1つの図（全ページ）で読むセルの数の上限。変換は同期処理のため、細工した巨大な図で処理が長く止まらないようにする。 */
const MAX_CELLS = 100_000;

/**
 * 1つの図の展開量の残り。ページとstencilの展開で共有し、合計に上限をかける。
 */
export interface InflateBudget {
    /** 展開してよい残りのバイト数。 */
    remaining: number;
}

/**
 * 1つの図の展開量の残りを、上限いっぱいで作る。
 * @returns 新しい残量。
 */
export function createInflateBudget(): InflateBudget {
    return { remaining: MAX_INFLATED_BYTES };
}

/**
 * 画像のdata URLからSVGの文字列を取り出す。
 * @param dataUrl - `data:image/svg+xml`で始まるURL（Base64またはパーセントエンコード）。
 * @returns SVGの文字列。SVGのdata URLでなければundefined。
 */
export function svgTextFromDataUrl(dataUrl: string): string | undefined {
    const match = /^data:image\/svg\+xml(;[^,]*)?,/i.exec(dataUrl);
    if (!match) return undefined;
    const payload = dataUrl.slice(match[0].length);
    try {
        return /;base64/i.test(match[1] ?? '') ? Buffer.from(payload, 'base64').toString('utf8') : decodeURIComponent(payload);
    } catch {
        return undefined;
    }
}

/**
 * SVGの文字列から、draw.ioの図を読む。
 * @param svg - SVG文書の文字列。
 * @param budget - 展開量の残り（stencilの展開と共有する）。
 * @returns 図とSVGの表示寸法。draw.ioの図を含まないSVGならundefined。
 * @throws Error - 図はあるが壊れている（XMLの誤り・展開の失敗・展開量やセル数の上限超過）場合。
 */
export function readDrawioSource(svg: string, budget: InflateBudget): DrawioSource | undefined {
    const root = readRootStartTag(svg);
    if (!root || localName(root.name) !== 'svg') return undefined;
    const content = root.attributes.content;
    if (!content || !/<(?:mxfile|mxGraphModel)\b/.test(content)) return undefined;
    const file = parseXml(content);
    const pages: DrawioPage[] = [];
    if (file.name === 'mxGraphModel') {
        pages.push({ name: '', cells: readCells(file) });
    } else if (file.name === 'mxfile') {
        for (const diagram of file.children.filter((child) => child.name === 'diagram')) {
            const model = diagram.children.find((child) => child.name === 'mxGraphModel')
                ?? (diagram.text.trim() ? parseXml(inflateDrawioText(diagram.text.trim(), budget)) : undefined);
            if (!model || model.name !== 'mxGraphModel') throw new Error('a page has no diagram model');
            pages.push({ name: diagram.attributes.name ?? '', cells: readCells(model) });
        }
    }
    if (!pages.length) throw new Error('the file has no pages');
    if (pages.reduce((sum, page) => sum + page.cells.length, 0) > MAX_CELLS) throw new Error(`the diagram has more than ${MAX_CELLS} cells`);
    return { pages, viewSize: readViewSize(root.attributes) };
}

/**
 * 圧縮されたページ・stencilを展開する（Base64→raw inflate→必要ならURIデコード）。
 * @param text - Base64の文字列。
 * @param budget - 展開量の残り。展開した分だけ減らす。
 * @returns 展開したXMLの文字列。
 * @throws Error - Base64・圧縮の形式が不正、または展開量が残りを超える場合（文言はNode内部の表現を含めない）。
 */
export function inflateDrawioText(text: string, budget: InflateBudget): string {
    const compressed = Buffer.from(text.replace(/\s+/g, ''), 'base64');
    if (!compressed.length) throw new Error('the compressed data is empty');
    let bytes: Buffer;
    try {
        bytes = inflateRawSync(compressed, { maxOutputLength: Math.max(1, budget.remaining) });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
            throw new Error(`the compressed data expands beyond ${MAX_INFLATED_BYTES / 1024 / 1024} MB`);
        }
        throw new Error('the compressed data is invalid');
    }
    budget.remaining -= bytes.length;
    const inflated = bytes.toString('utf8');
    // draw.ioは圧縮前にencodeURIComponentを通す（古い版は通さない）。`%3C`（<）で始まるかで見分ける。
    return /^\s*%3C/i.test(inflated) ? decodeURIComponent(inflated) : inflated;
}

/**
 * SVGの固有の寸法を読む。viewBoxを優先し、なければwidth・height（px・単位なしだけ）を使う。
 * @param attributes - ルート要素の属性。
 * @returns 幅と高さ。正の値として読めなければundefined。
 */
function readViewSize(attributes: Record<string, string>): { width: number; height: number } | undefined {
    const box = attributes.viewBox?.trim().split(/[\s,]+/).map(Number);
    if (box && box.length === 4 && box[2] > 0 && box[3] > 0 && box.every(Number.isFinite)) return { width: box[2], height: box[3] };
    /** 長さの属性を数値にする。 */
    const length = (value: string | undefined): number => /^\s*[\d.]+(?:px)?\s*$/.test(value ?? '') ? parseFloat(value!) : Number.NaN;
    const width = length(attributes.width);
    const height = length(attributes.height);
    return width > 0 && height > 0 ? { width, height } : undefined;
}

/**
 * モデルのセルを文書の順に平らにする。UserObject・objectはid・labelを持ち、中のmxCellが残りを持つ。
 * @param model - mxGraphModel要素。
 * @returns セルの一覧。
 */
function readCells(model: XmlElement): DrawioCell[] {
    const root = model.children.find((child) => child.name === 'root');
    if (!root) return [];
    const cells: DrawioCell[] = [];
    for (const child of root.children) {
        if (child.name === 'mxCell') {
            cells.push(cellOf(child, child.attributes.id ?? '', child.attributes.value ?? ''));
        } else if (child.name === 'UserObject' || child.name === 'object') {
            const inner = child.children.find((item) => item.name === 'mxCell');
            if (inner) cells.push(cellOf(inner, child.attributes.id ?? inner.attributes.id ?? '', child.attributes.label ?? ''));
        }
    }
    return cells;
}

/**
 * mxCell要素をセルにする。
 * @param element - mxCell要素。
 * @param id - セルのID。
 * @param value - ラベル。
 * @returns セル。
 */
function cellOf(element: XmlElement, id: string, value: string): DrawioCell {
    const attributes = element.attributes;
    const geometry = element.children.find((child) => child.name === 'mxGeometry');
    return {
        id,
        parent: attributes.parent,
        value,
        style: attributes.style ?? '',
        vertex: attributes.vertex === '1',
        edge: attributes.edge === '1',
        source: attributes.source,
        target: attributes.target,
        visible: attributes.visible !== '0',
        collapsed: attributes.collapsed === '1',
        geometry: geometry ? geometryOf(geometry) : undefined
    };
}

/**
 * mxGeometry要素を読む。
 * @param element - mxGeometry要素。
 * @returns 位置と寸法。数値でない値は0。
 */
function geometryOf(element: XmlElement): DrawioGeometry {
    const attributes = element.attributes;
    /** 属性を数値にする。 */
    const number = (value: string | undefined): number => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
    };
    /** mxPoint要素を点にする。 */
    const point = (item: XmlElement): DrawioPoint => ({ x: number(item.attributes.x), y: number(item.attributes.y) });
    const geometry: DrawioGeometry = {
        x: number(attributes.x), y: number(attributes.y),
        width: number(attributes.width), height: number(attributes.height),
        relative: attributes.relative === '1',
        points: []
    };
    for (const child of element.children) {
        if (child.name === 'mxPoint') {
            if (child.attributes.as === 'sourcePoint') geometry.sourcePoint = point(child);
            else if (child.attributes.as === 'targetPoint') geometry.targetPoint = point(child);
            else if (child.attributes.as === 'offset') geometry.offset = point(child);
        } else if (child.name === 'Array' && child.attributes.as === 'points') {
            geometry.points = child.children.filter((item) => item.name === 'mxPoint').map(point);
        }
    }
    return geometry;
}

/**
 * 文書の最初の要素の開始タグだけを読む。SVG全体（描画用の要素）は解析しない。
 * @param text - XML文書。
 * @returns ルート要素（子と文字列は空）。見つからなければundefined。
 */
function readRootStartTag(text: string): XmlElement | undefined {
    let position = 0;
    for (;;) {
        position = text.indexOf('<', position);
        if (position < 0) return undefined;
        if (text.startsWith('<?', position)) position = endOf(text, '?>', position);
        else if (text.startsWith('<!--', position)) position = endOf(text, '-->', position);
        else if (text.startsWith('<!', position)) position = endOf(text, '>', position);
        else break;
    }
    const parser = new XmlParser(text);
    parser.position = position;
    return parser.readStartTag()?.element;
}

/**
 * 区切りの直後の位置を返す。
 * @param text - 文書。
 * @param terminator - 区切り。
 * @param from - 探し始める位置。
 * @returns 区切りの直後。
 * @throws Error - 区切りがない場合。
 */
function endOf(text: string, terminator: string, from: number): number {
    const end = text.indexOf(terminator, from);
    if (end < 0) throw new Error(`unterminated markup (${terminator})`);
    return end + terminator.length;
}

/**
 * 要素名から名前空間の接頭辞を除く。
 * @param name - 要素名。
 * @returns 接頭辞のない名前。
 */
function localName(name: string): string {
    return name.slice(name.indexOf(':') + 1);
}

/**
 * XML文書を要素の木にする。
 * @param text - XML文書。
 * @returns ルート要素。
 * @throws Error - 整形式でない場合。
 */
export function parseXml(text: string): XmlElement {
    const parser = new XmlParser(text);
    const root = parser.readDocument();
    if (!root) throw new Error('the XML has no root element');
    return root;
}

/**
 * 図のファイルに必要なXMLの構文（要素・属性・文字列・CDATA・コメント・処理命令）だけを読む解析器。
 * DOCTYPEの内部サブセットと独自の実体は読まず、文字参照と定義済みの5つの実体だけを戻す。
 */
class XmlParser {
    /** 次に読む位置。 */
    position = 0;

    /**
     * @param text - XML文書。
     */
    constructor(private readonly text: string) {}

    /**
     * 文書全体を読む。
     * @returns ルート要素。要素がなければundefined。
     */
    readDocument(): XmlElement | undefined {
        const stack: XmlElement[] = [];
        let root: XmlElement | undefined;
        const text = this.text;
        while (this.position < text.length) {
            const open = text.indexOf('<', this.position);
            const textEnd = open < 0 ? text.length : open;
            if (stack.length && textEnd > this.position) stack[stack.length - 1].text += decodeEntities(text.slice(this.position, textEnd));
            if (open < 0) break;
            this.position = open;
            if (text.startsWith('<!--', open)) { this.position = endOf(text, '-->', open); continue; }
            if (text.startsWith('<![CDATA[', open)) {
                const end = endOf(text, ']]>', open);
                if (stack.length) stack[stack.length - 1].text += text.slice(open + 9, end - 3);
                this.position = end;
                continue;
            }
            if (text.startsWith('<?', open)) { this.position = endOf(text, '?>', open); continue; }
            if (text.startsWith('<!', open)) { this.position = endOf(text, '>', open); continue; }
            if (text.startsWith('</', open)) {
                const end = endOf(text, '>', open);
                const name = text.slice(open + 2, end - 1).trim();
                const element = stack.pop();
                if (!element || element.name !== name) throw new Error(`mismatched end tag </${name}>`);
                this.position = end;
                continue;
            }
            const tag = this.readStartTag();
            if (!tag) throw new Error('malformed start tag');
            if (stack.length) stack[stack.length - 1].children.push(tag.element);
            else if (root) throw new Error('more than one root element');
            else root = tag.element;
            if (!tag.selfClosing) stack.push(tag.element);
        }
        if (stack.length) throw new Error(`unclosed element <${stack[stack.length - 1].name}>`);
        return root;
    }

    /**
     * 現在位置（`<`）から開始タグを読む。
     * @returns 要素と、空要素タグ（`/>`）か。開始タグでなければundefined。
     */
    readStartTag(): { element: XmlElement; selfClosing: boolean } | undefined {
        const text = this.text;
        const nameMatch = /^<([A-Za-z_][\w.:-]*)/.exec(text.slice(this.position, this.position + 256));
        if (!nameMatch) return undefined;
        const element: XmlElement = { name: nameMatch[1], attributes: {}, children: [], text: '' };
        let position = this.position + nameMatch[0].length;
        const attribute = /\s*([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/y;
        for (;;) {
            attribute.lastIndex = position;
            const match = attribute.exec(text);
            if (!match) break;
            element.attributes[match[1]] = decodeEntities(match[3] ?? match[4]);
            position = attribute.lastIndex;
        }
        const close = /\s*(\/?)>/y;
        close.lastIndex = position;
        const end = close.exec(text);
        if (!end) throw new Error(`malformed start tag <${element.name}>`);
        this.position = close.lastIndex;
        return { element, selfClosing: end[1] === '/' };
    }
}

/**
 * XMLの文字参照と定義済みの実体を戻す。それ以外の`&name;`はそのまま残す。
 * @param value - 属性値・文字列。
 * @returns 戻した文字列。
 */
function decodeEntities(value: string): string {
    if (!value.includes('&')) return value;
    return value.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (whole, entity: string) => {
        if (entity[0] === '#') {
            const code = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
            return code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : whole;
        }
        return ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[entity];
    });
}
