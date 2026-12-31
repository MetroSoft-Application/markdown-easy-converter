/**
 * @fileoverview draw.ioの図の中間表現（drawio.ts）を、Excelの描画パーツ（DrawingML）の図形へ書き出す。実行境界: Node（CLI）。
 *
 * 図の要素（図形・線・1つのセルの複数の図形のまとまり）を、それぞれシート上の絶対位置に置いた独立の配置（xdr:absoluteAnchor）にする。
 * セルに固定（oneCellAnchor）しないのは、列のピクセル幅が環境（標準フォント・DPI。Calcでは約22px）で変わり、要素ごとに
 * 列から位置を決め直すと要素の間隔だけが縮んで図が崩れるため。絶対位置なら要素どうしの位置関係は列の幅に左右されない
 * （図全体の位置は、画像として置く位置の見積もり（列の幅COLUMN_WIDTH_PX）からずれ得る）。
 * 図全体をグループにしないのは、Excelでグループ化を解除する操作をしなくても、コネクタの接続（stCxn・endCxn）が
 * シート上の図形どうしを直接指すようにするため。
 * 図は、画像として置くはずだった位置（左上のセルとずれ）・大きさの枠に縦横比を保って収める。モデル座標から
 * シート上の位置への換算（平行移動と縮尺）はここで行い、各要素の位置・大きさ・線の点に掛ける。文字の大きさ・線の太さ・
 * 文字の余白にも同じ縮尺を掛ける。1つのセルの複数の図形のまとまり（stencil）だけは小さなグループにし、その子はモデル座標のまま
 * グループの変換（chOff・chExt → off・ext）でExcelに伸縮させる。
 *
 * 不変条件: 図形のID（cNvPr id）は描画パーツ全体で一意（呼び出し側の採番に従う）。要素の並び順はECMA-376のスキーマ順で、
 * 配置の順は描く順。図形の名前は図の名前（draw.io N）で始め、どの図の要素かを分かるようにする。代替テキストは図の最初の要素に付ける。
 * 文字列はescapeXmlを通す。座標はすべて整数のEMU。同じ入力から同じXMLを作る。
 *
 * 位置・形・塗り・線の書き出し（drawioElements）はDOCX（src/docx/drawioXml.ts）と共有する。要素の包み方と文字だけが
 * アプリで違うため、DrawioDialectで差し替える。
 */
import { escapeXml } from '../docx/mathml';
import type {
    DrawioArrow, DrawioDrawing, DrawioGroup, DrawioItem, DrawioLine, DrawioPaint, DrawioPathCommand, DrawioRect, DrawioShape, DrawioText
} from './drawio';
import type { DrawioPoint } from './drawioSource';

/** CSSピクセルからEMUへの換算。 */
const EMU_PER_PIXEL = 9525;
/** 1度あたりのDrawingMLの角度の単位。 */
const ANGLE_UNIT = 60000;
/** DrawingMLの線の太さの最大値（EMU、ST_LineWidthの上限）。 */
const MAX_LINE_WIDTH = 20116800;
/** 文字の内側の余白（bodyPrのlIns・tIns・rIns・bIns、ST_Coordinate32）の最大値（EMU、int32の上限）。 */
const MAX_INSET = 2147483647;
/** DrawingMLの文字サイズの最小値（1/100pt、1pt）。縮小した図の小さな文字もこれ未満にしない。 */
const MIN_FONT_SIZE = 100;
/** DrawingMLの文字サイズの最大値（1/100pt、4000pt）。スキーマの上限。 */
const MAX_FONT_SIZE = 400000;

/** 図を置く位置と大きさ（CSSピクセル）。 */
export interface DrawioAnchor {
    /** 画像としての表示寸法。図はこの枠に縦横比を保って収める。 */
    widthPx: number;
    /** 画像としての表示の高さ。 */
    heightPx: number;
    /** 枠の左上の、シートの左上からの横の位置の見積もり（左上のセルの左端の位置＋セル内のずれ）。 */
    sheetXPx: number;
    /** 枠の左上の、シートの上端からの縦の位置（左上のセルの上端の位置＋セル内のずれ）。 */
    sheetYPx: number;
}

/** 書き出しの設定。 */
export interface DrawioXmlOptions {
    /** 図形のIDを採番する。描画パーツ全体で一意の値を返すこと。 */
    nextId: () => number;
    /** フォント名のない文字に使う、本文のフォント名。 */
    baseFont: string;
    /** 図の名前（draw.io N）。各要素の名前の先頭に付ける。 */
    name: string;
    /** 図の代替テキスト（画像の代替テキストと同じ）。図の最初の要素のdescrに書く。 */
    alt: string;
}

/**
 * 書き出し先のアプリ（Excel・Word）で違う部分。引数のXMLはDrawingML（a:）の共通部分と、エスケープ済みの属性だけを含む。
 */
export interface DrawioDialect {
    /**
     * 図形・テキストボックス・フリーフォームを包む。
     * @param nonVisual - cNvPrの属性（id・name・descr）。
     * @param textBox - テキストボックスか。
     * @param properties - spPrの中身。
     * @param text - textで書き出した文字。文字がなければ空文字列。
     */
    shape(nonVisual: string, textBox: boolean, properties: string, text: string): string;
    /**
     * コネクタを包む。
     * @param nonVisual - cNvPrの属性。
     * @param connections - stCxn・endCxn要素。接続がなければ空文字列。
     * @param properties - spPrの中身。
     */
    connector(nonVisual: string, connections: string, properties: string): string;
    /**
     * まとまり（グループ）を包む。
     * @param nonVisual - cNvPrの属性。
     * @param transform - グループの変換（a:xfrm）。
     * @param children - 子の図形。
     */
    group(nonVisual: string, transform: string, children: string): string;
    /**
     * 文字を書き出す。
     * @param text - 文字。
     * @param scale - モデル座標1あたりの表示上のCSSピクセル。
     * @param baseFont - フォント名のない文字に使うフォント名。
     */
    text(text: DrawioText, scale: number, baseFont: string): string;
}

/** Excelの描画パーツ（xdr:）の書き方。 */
const EXCEL_DIALECT: DrawioDialect = {
    shape: (nonVisual, textBox, properties, text) =>
        `<xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr ${nonVisual}/><xdr:cNvSpPr${textBox ? ' txBox="1"' : ''}/></xdr:nvSpPr>`
        + `<xdr:spPr>${properties}</xdr:spPr>${text}</xdr:sp>`,
    connector: (nonVisual, connections, properties) =>
        `<xdr:cxnSp macro=""><xdr:nvCxnSpPr><xdr:cNvPr ${nonVisual}/><xdr:cNvCxnSpPr>${connections}</xdr:cNvCxnSpPr></xdr:nvCxnSpPr>`
        + `<xdr:spPr>${properties}</xdr:spPr></xdr:cxnSp>`,
    group: (nonVisual, transform, children) =>
        `<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr ${nonVisual}/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr><xdr:grpSpPr>${transform}</xdr:grpSpPr>${children}</xdr:grpSp>`,
    text: textBodyXml
};

/** 書き出し中の状態。 */
interface WriteContext {
    /** 書き出し先のアプリの書き方。 */
    dialect: DrawioDialect;
    /** 書き出しの設定（IDの採番・本文のフォント・名前）。 */
    options: DrawioXmlOptions;
    /** モデル座標1あたりの表示上のCSSピクセル（文字の大きさ・線の太さに掛ける）。 */
    scale: number;
    /** モデル座標の点を、シート上の位置（CSSピクセル）へ換算する。 */
    toSheet: (point: DrawioPoint) => DrawioPoint;
    /** 接続先のセルのIDから図形のID。 */
    shapeIds: Map<string, number>;
    /** 要素から図形のID。 */
    itemIds: Map<DrawioItem, number>;
    /** まだ書いていない代替テキスト。最初の要素に書いたら空にする。 */
    pendingAlt: string | undefined;
}

/** 最上位の要素1つの書き出し結果。 */
export interface PlacedXml {
    /** 要素のXML（Excelではsp・cxnSp・grpSp）。 */
    xml: string;
    /** 要素の枠の左上（xfrmのoff、EMU）。配置の位置（xdr:pos）に使う。 */
    off: DrawioPoint;
    /** 要素の幅・高さ（xfrmのext、EMU）。配置の大きさ（xdr:ext）に使う。 */
    ext: { width: number; height: number };
}

/**
 * 図を、要素ごとにシート上の絶対位置に置いた図形（xdr:absoluteAnchorの並び）として書き出す。
 * @param drawing - 変換した図。
 * @param anchor - 置く位置と大きさ。
 * @param options - IDの採番・フォント・名前・代替テキスト。
 * @returns absoluteAnchor要素を描く順に並べたXML。要素がなければ空文字列。
 */
export function drawioAnchorsXml(drawing: DrawioDrawing, anchor: DrawioAnchor, options: DrawioXmlOptions): string {
    // 配置の位置はxfrmのoffと同じ値にする。枠の左上がシートの外（負の位置）になる場合はシートの端（0）に置く。
    return drawioElements(drawing, anchor, options, EXCEL_DIALECT).map((placed) => '<xdr:absoluteAnchor>'
        + `<xdr:pos x="${Math.max(0, placed.off.x)}" y="${Math.max(0, placed.off.y)}"/>`
        + `<xdr:ext cx="${placed.ext.width}" cy="${placed.ext.height}"/>`
        + placed.xml + '<xdr:clientData/></xdr:absoluteAnchor>').join('');
}

/**
 * 図の要素を、枠の位置・縮尺へ換算して書き出す。ExcelとWordで共有する。
 * @param drawing - 変換した図。
 * @param anchor - 図を収める枠。Wordではキャンバスの左上が原点（sheetXPx・sheetYPxは0）。
 * @param options - IDの採番・フォント・名前・代替テキスト。
 * @param dialect - 書き出し先のアプリの書き方。
 * @returns 描く順の要素のXMLと枠。
 */
export function drawioElements(
    drawing: DrawioDrawing, anchor: DrawioAnchor, options: DrawioXmlOptions, dialect: DrawioDialect
): PlacedXml[] {
    const bounds = drawing.bounds;
    // モデル座標で枠に写す範囲は、SVGの表示範囲（図の範囲を中心に置いた矩形）。図の範囲がSVGより大きく見積もられた場合は範囲に広げる。
    const view = drawing.viewSize ?? { width: bounds.width, height: bounds.height };
    const width = Math.max(view.width, bounds.width, 1);
    const height = Math.max(view.height, bounds.height, 1);
    const left = bounds.x + bounds.width / 2 - width / 2;
    const top = bounds.y + bounds.height / 2 - height / 2;
    const scale = Math.min(anchor.widthPx / width, anchor.heightPx / height);
    const context: WriteContext = {
        dialect, options, scale, shapeIds: new Map(), itemIds: new Map(), pendingAlt: options.alt,
        toSheet: (point) => ({ x: anchor.sheetXPx + (point.x - left) * scale, y: anchor.sheetYPx + (point.y - top) * scale })
    };
    assignIds(drawing.items, context);
    return drawing.items.map((item) =>
        item.type === 'group' ? groupXml(item, context) : item.type === 'line' ? lineXml(item, context) : shapeXml(item, context, true));
}

/**
 * 書き出す前に全要素へIDを振る。線（コネクタ）が後ろに描かれる図形を接続先として参照できるようにするため。
 * @param items - 要素。
 * @param context - 書き出し中の状態。
 */
function assignIds(items: DrawioItem[], context: WriteContext): void {
    for (const item of items) {
        const id = context.options.nextId();
        context.itemIds.set(item, id);
        if (item.type === 'group') assignIds(item.items, context);
        else if (item.type === 'shape' && item.cellId && !context.shapeIds.has(item.cellId)) context.shapeIds.set(item.cellId, id);
    }
}

/**
 * 図形のID・名前・代替テキストの属性を書き出す。代替テキストは図の最初の要素にだけ書く。
 * @param id - 図形のID。
 * @param kind - 名前の種類の部分（Shape・TextBox・Connector・Freeform・Group）。
 * @param context - 書き出し中の状態。
 * @param top - 最上位の要素か（まとまりの子には代替テキストを書かない）。
 * @returns cNvPr要素の属性。
 */
function nonVisualXml(id: number, kind: string, context: WriteContext, top: boolean): string {
    const alt = top ? context.pendingAlt : undefined;
    if (top) context.pendingAlt = undefined;
    return `id="${id}" name="${escapeXml(`${context.options.name} ${kind} ${id}`)}"${alt ? ` descr="${escapeXml(alt)}"` : ''}`;
}

/**
 * モデル座標の矩形を、シート上の位置・大きさ（EMU）にする。
 * @param box - モデル座標の矩形。
 * @param context - 書き出し中の状態（換算）。
 * @returns 左上と幅・高さ（EMU）。
 */
function sheetBox(box: DrawioRect, context: WriteContext): { off: DrawioPoint; ext: { width: number; height: number } } {
    const origin = context.toSheet(box);
    return { off: { x: emu(origin.x), y: emu(origin.y) }, ext: { width: emu(box.width * context.scale), height: emu(box.height * context.scale) } };
}

/**
 * 1つのセルの複数の図形をグループにする。グループの枠はシート上の位置・大きさ、子の座標空間はモデル座標のまま
 * （chOff・chExtをモデル座標の枠にし、Excelが伸縮する）。
 * @param group - まとまり。
 * @param context - 書き出し中の状態。
 * @returns グループのXMLと枠。
 */
function groupXml(group: DrawioGroup, context: WriteContext): PlacedXml {
    const id = context.itemIds.get(group)!;
    const { x, y, width, height } = group.box;
    const placed = sheetBox(group.box, context);
    const transform = `<a:xfrm><a:off x="${placed.off.x}" y="${placed.off.y}"/><a:ext cx="${placed.ext.width}" cy="${placed.ext.height}"/>`
        + `<a:chOff x="${emu(x)}" y="${emu(y)}"/><a:chExt cx="${emu(width)}" cy="${emu(height)}"/></a:xfrm>`;
    const xml = context.dialect.group(nonVisualXml(id, 'Group', context, true), transform,
        group.items.map((item) => shapeXml(item, context, false).xml).join(''));
    return { xml, ...placed };
}

/**
 * 図形を書き出す。
 * @param shape - 図形。
 * @param context - 書き出し中の状態。
 * @param top - 最上位の要素か。trueならシート上の位置・大きさで書き、falseならまとまりの子としてモデル座標のまま書く。
 * @returns 図形のXMLと枠。
 */
function shapeXml(shape: DrawioShape, context: WriteContext, top: boolean): PlacedXml {
    const id = context.itemIds.get(shape)!;
    const { off, ext } = top
        ? sheetBox(shape.box, context)
        : { off: { x: emu(shape.box.x), y: emu(shape.box.y) }, ext: { width: emu(shape.box.width), height: emu(shape.box.height) } };
    // 回転はxsd:int（ST_Angle）なので、どの経路の図形も0以上360度未満にしてから書く。丸めて360度になれば0にする。
    const angle = Math.round((((shape.rotation % 360) + 360) % 360) * ANGLE_UNIT) % (360 * ANGLE_UNIT);
    const rotation = angle ? ` rot="${angle}"` : '';
    const geometry = shape.geometry.type === 'preset'
        ? presetGeometryXml(shape.geometry.name, shape.geometry.adjust)
        : customGeometryXml(shape.geometry.paths, shape.geometry.width, shape.geometry.height, ext.width, ext.height);
    const xml = context.dialect.shape(nonVisualXml(id, shape.textBox ? 'TextBox' : 'Shape', context, top), Boolean(shape.textBox),
        `<a:xfrm${rotation}><a:off x="${off.x}" y="${off.y}"/><a:ext cx="${ext.width}" cy="${ext.height}"/></a:xfrm>`
        + geometry + fillXml(shape.paint) + lineStyleXml(shape.paint, context),
        shape.text ? context.dialect.text(shape.text, context.scale, context.options.baseFont) : '');
    return { xml, off, ext };
}

/**
 * 線を書き出す。点はシート上の位置へ換算してから使う。2点の直線と、コネクタの形（connector）を持つ3点以上の経路は
 * コネクタにし、接続先があれば図形へ接続する（図形を動かすと追従する）。
 * それ以外の3点以上の経路・曲線はフリーフォームの開いた経路にする。
 * @param line - 線。
 * @param context - 書き出し中の状態。
 * @returns XMLと枠。
 */
function lineXml(line: DrawioLine, context: WriteContext): PlacedXml {
    const id = context.itemIds.get(line)!;
    const points = line.points.map((point) => context.toSheet(point));
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    const off = { x: emu(left), y: emu(top) };
    const ext = { width: emu(Math.max(...xs) - left), height: emu(Math.max(...ys) - top) };
    const style = lineStyleXml(line.paint, context, line.startArrow, line.endArrow);
    /** 接続を書き出す。接続先の図形がない場合は書かない。 */
    const connection = (tag: string, value: DrawioLine['start']): string => {
        const target = value && context.shapeIds.get(value.cellId);
        return target ? `<a:${tag} id="${target}" idx="${value.site}"/>` : '';
    };
    const connections = connection('stCxn', line.start) + connection('endCxn', line.end);
    if (line.connector) {
        // 折れ線・曲線のコネクタ。枠は形（DrawioConnectorShape）の枠をシート上へ写したもので、反転は形のとおり。
        // 回転は書かない。形の側（connectorOf）で、LibreOffice Calcも形どおりに描く組み合わせ（横に長い枠のZ字・S字）だけを選んでいる。
        const shape = line.connector;
        const placed = sheetBox(shape.box, context);
        const attributes = (shape.flipH ? ' flipH="1"' : '') + (shape.flipV ? ' flipV="1"' : '');
        const guide = `<a:gd name="adj1" fmla="val ${Math.max(-2147483648, Math.min(2147483647, shape.adjust))}"/>`;
        const xml = context.dialect.connector(nonVisualXml(id, 'Connector', context, true), connections,
            `<a:xfrm${attributes}><a:off x="${placed.off.x}" y="${placed.off.y}"/><a:ext cx="${placed.ext.width}" cy="${placed.ext.height}"/></a:xfrm>`
            + `<a:prstGeom prst="${shape.preset}"><a:avLst>${guide}</a:avLst></a:prstGeom><a:noFill/>` + style);
        return { xml, ...placed };
    }
    if (points.length === 2 && !line.curved) {
        const [from, to] = points;
        const flip = (to.x < from.x ? ' flipH="1"' : '') + (to.y < from.y ? ' flipV="1"' : '');
        const xml = context.dialect.connector(nonVisualXml(id, 'Connector', context, true), connections,
            `<a:xfrm${flip}><a:off x="${off.x}" y="${off.y}"/><a:ext cx="${ext.width}" cy="${ext.height}"/></a:xfrm>`
            + '<a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom><a:noFill/>' + style);
        return { xml, off, ext };
    }
    const local = points.map((point) => ({ x: point.x - left, y: point.y - top }));
    const commands: DrawioPathCommand[] = [{ type: 'M', ...local[0] }];
    if (line.curved) {
        // draw.ioの曲線は、各経由点を制御点にして隣の経由点との中点を通る2次ベジェ曲線でつなぐ。
        for (let index = 1; index < local.length - 1; index += 1) {
            const control = local[index];
            const next = index === local.length - 2 ? local[index + 1] : { x: (control.x + local[index + 1].x) / 2, y: (control.y + local[index + 1].y) / 2 };
            commands.push({ type: 'Q', x1: control.x, y1: control.y, x: next.x, y: next.y });
        }
    } else {
        for (const point of local.slice(1)) commands.push({ type: 'L', ...point });
    }
    const width = Math.max(...xs) - left;
    const height = Math.max(...ys) - top;
    const xml = context.dialect.shape(nonVisualXml(id, 'Freeform', context, true), false,
        `<a:xfrm><a:off x="${off.x}" y="${off.y}"/><a:ext cx="${ext.width}" cy="${ext.height}"/></a:xfrm>`
        + customGeometryXml([{ commands, fill: false, stroke: true }], width, height, ext.width, ext.height)
        + '<a:noFill/>' + style, '');
    return { xml, off, ext };
}

/**
 * 標準図形の形を書き出す。
 * @param name - 標準図形の名前。
 * @param adjust - 調整値。
 * @returns prstGeom要素のXML。
 */
function presetGeometryXml(name: string, adjust: Record<string, number> | undefined): string {
    // 調整値は数式の整数として読まれるため、指数表記にならないようint32の範囲の整数にして書く。
    const guides = Object.entries(adjust ?? {})
        .map(([key, value]) => `<a:gd name="${key}" fmla="val ${Math.max(-2147483648, Math.min(2147483647, Math.round(value)))}"/>`).join('');
    return `<a:prstGeom prst="${name}"><a:avLst>${guides}</a:avLst></a:prstGeom>`;
}

/**
 * フリーフォームの形を書き出す。経路の座標（0〜width・0〜height）を、図形の大きさ（EMU）の整数座標へ写す。
 * DrawingMLの経路の座標は整数のため。
 * @param paths - 経路。
 * @param width - 経路の座標空間の幅。
 * @param height - 経路の座標空間の高さ。
 * @param extWidth - 図形の幅（EMU）。
 * @param extHeight - 図形の高さ（EMU）。
 * @returns custGeom要素のXML。
 */
function customGeometryXml(
    paths: Array<{ commands: DrawioPathCommand[]; fill: boolean; stroke: boolean }>, width: number, height: number, extWidth: number, extHeight: number
): string {
    const pathWidth = Math.max(1, extWidth);
    const pathHeight = Math.max(1, extHeight);
    /** 経路の座標を整数の点にする。 */
    const point = (x: number, y: number): string =>
        `<a:pt x="${Math.round(width ? x / width * pathWidth : 0)}" y="${Math.round(height ? y / height * pathHeight : 0)}"/>`;
    const body = paths.map((path) => {
        const commands = path.commands.map((command) => {
            switch (command.type) {
                case 'M': return `<a:moveTo>${point(command.x, command.y)}</a:moveTo>`;
                case 'L': return `<a:lnTo>${point(command.x, command.y)}</a:lnTo>`;
                case 'Q': return `<a:quadBezTo>${point(command.x1, command.y1)}${point(command.x, command.y)}</a:quadBezTo>`;
                case 'C': return `<a:cubicBezTo>${point(command.x1, command.y1)}${point(command.x2, command.y2)}${point(command.x, command.y)}</a:cubicBezTo>`;
                default: return '<a:close/>';
            }
        }).join('');
        const flags = (path.fill ? '' : ' fill="none"') + (path.stroke ? '' : ' stroke="0"');
        return `<a:path w="${pathWidth}" h="${pathHeight}"${flags}>${commands}</a:path>`;
    }).join('');
    return '<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/>'
        + `<a:pathLst>${body}</a:pathLst></a:custGeom>`;
}

/**
 * 塗りを書き出す。
 * @param paint - 塗りと線。
 * @returns 塗りのXML（noFillまたはsolidFill）。
 */
function fillXml(paint: DrawioPaint): string {
    return paint.fill ? `<a:solidFill>${colorXml(paint.fill, paint.fillAlpha)}</a:solidFill>` : '<a:noFill/>';
}

/**
 * 線の書式を書き出す。
 * @param paint - 塗りと線。
 * @param context - 書き出し中の状態（縮尺）。
 * @param start - 始点の矢印。
 * @param end - 終点の矢印。
 * @returns ln要素のXML。
 */
function lineStyleXml(paint: DrawioPaint, context: WriteContext, start?: DrawioArrow, end?: DrawioArrow): string {
    if (!paint.stroke || paint.strokeWidth <= 0) return '<a:ln><a:noFill/></a:ln>';
    /** 線の端を書き出す。 */
    const arrow = (tag: string, value: DrawioArrow | undefined): string =>
        value ? `<a:${tag} type="${value.type}" w="${value.size}" len="${value.size}"/>` : '';
    // 線の太さはExcelの上限（20116800EMU）を超えないようにする。
    return `<a:ln w="${Math.min(MAX_LINE_WIDTH, Math.max(1, emu(paint.strokeWidth * context.scale)))}"><a:solidFill>${colorXml(paint.stroke, paint.strokeAlpha)}</a:solidFill>`
        + (paint.dashed ? dashXml(paint.dash) : '')
        + arrow('headEnd', start) + arrow('tailEnd', end) + '</a:ln>';
}

/**
 * 破線の種類を書き出す。線と間隔の長さがあれば、その比のとおりの任意の破線（custDash）にする。DrawingMLの長さは
 * 線の太さに対する千分率（100000が線の太さと同じ）で、int32の範囲の正の整数に丸める。
 * @param dash - 線と間隔の長さ（線の太さに対する倍率、偶数個）。undefinedなら既定の破線。
 * @returns prstDashまたはcustDash要素のXML。
 */
function dashXml(dash: number[] | undefined): string {
    if (!dash?.length) return '<a:prstDash val="dash"/>';
    /** 倍率をDrawingMLの千分率にする。 */
    const unit = (value: number): number => Math.max(1, Math.min(2147483647, Math.round(value * 100000)));
    const pairs: string[] = [];
    for (let index = 0; index + 1 < dash.length; index += 2) pairs.push(`<a:ds d="${unit(dash[index])}" sp="${unit(dash[index + 1])}"/>`);
    return `<a:custDash>${pairs.join('')}</a:custDash>`;
}

/**
 * 色を書き出す。
 * @param color - `RRGGBB`。
 * @param alpha - 不透明度（0〜1）。
 * @returns srgbClr要素のXML。
 */
function colorXml(color: string, alpha: number): string {
    return alpha < 1 ? `<a:srgbClr val="${color}"><a:alpha val="${Math.round(alpha * 100000)}"/></a:srgbClr>` : `<a:srgbClr val="${color}"/>`;
}

/**
 * Excelの図形の文字を書き出す。
 * @param text - 文字。
 * @param scale - モデル座標1あたりの表示上のCSSピクセル。
 * @param baseFont - フォント名のない文字に使う、本文のフォント名。
 * @returns txBody要素のXML。
 */
function textBodyXml(text: DrawioText, scale: number, baseFont: string): string {
    const size = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(text.fontSize * scale * 0.75 * 100)));
    const font = escapeXml(text.fontFamily ?? baseFont);
    /** ランの書式の属性（大きさ・太字・斜体・下線・取り消し線）。ラベル全体の太字・斜体はランの指定がなくても付ける。 */
    const propertiesOf = (bold: boolean, italic: boolean): string => `sz="${size}"${bold ? ' b="1"' : ''}${italic ? ' i="1"' : ''}`
        + `${text.underline ? ' u="sng"' : ''}${text.strike ? ' strike="sngStrike"' : ''}`;
    /** 文字色とフォントの要素。 */
    const fontsOf = (color: string): string =>
        `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="${font}"/><a:ea typeface="${font}"/><a:cs typeface="${font}"/>`;
    const properties = propertiesOf(text.bold, text.italic);
    const fonts = fontsOf(text.color);
    // HTMLのラベルの一部にだけ書式がある行は、ラン（DrawioRun）ごとに書式を付ける。そうでなければ行全体を1つのランにする。
    const paragraphs = text.lines.map((line, index) => {
        const runs = text.runs?.[index] ?? (line ? [{ text: line }] : []);
        return `<a:p><a:pPr algn="${text.align}"/>`
            + runs.filter((run) => run.text).map((run) => `<a:r><a:rPr ${propertiesOf(text.bold || run.bold === true, text.italic || run.italic === true)}>`
                + `${fontsOf(run.color ?? text.color)}</a:rPr><a:t>${escapeXml(run.text)}</a:t></a:r>`).join('')
            + `<a:endParaRPr ${properties}>${fonts}</a:endParaRPr></a:p>`;
    }).join('');
    /** 余白をEMUにし、ST_Coordinate32（int32）の範囲へ丸める。大きなspacingの図でもExcelが開けるようにする。 */
    const inset = (pixels: number): number => Math.min(MAX_INSET, Math.max(0, emu(pixels * scale)));
    const insets = text.insets;
    return `<xdr:txBody><a:bodyPr vertOverflow="overflow" horzOverflow="overflow"${text.vertical ? ' vert="vert270"' : ''}`
        + ` wrap="${text.wrap ? 'square' : 'none'}" lIns="${inset(insets.left)}" tIns="${inset(insets.top)}"`
        + ` rIns="${inset(insets.right)}" bIns="${inset(insets.bottom)}" rtlCol="0" anchor="${text.anchor}"/>`
        + `<a:lstStyle/>${paragraphs}</xdr:txBody>`;
}

/**
 * CSSピクセル（モデル座標）をEMUの整数にする。
 * @param pixels - ピクセル。
 * @returns EMU。
 */
function emu(pixels: number): number {
    return Math.round(pixels * EMU_PER_PIXEL);
}
