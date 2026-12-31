/**
 * @fileoverview draw.ioの図の中間表現（src/xlsx/drawio.ts）を、Wordの描画キャンバスの中の図形へ書き出す。実行境界: Node（CLI）。
 *
 * 図全体を、段落を基準に置いた描画キャンバス（wpc:wpc）にし、要素（図形・線・まとまり）をその中へ1つずつ置く。グループにしないのは、
 * グループ化を解除せずに1つずつ編集でき、コネクタの接続（stCxn・endCxn）が図形の移動に追従するようにするため。
 * Wordのコネクタはキャンバスの中でだけ接続できる。行内ではなく段落を基準に置くのは、LibreOffice Writerが行内のキャンバスの中の
 * 図形を1つずつ選べず、グループに入ることも解除もできないため。
 * 位置・形・塗り・線はXLSXと同じ処理（drawioElements）で書き、包む要素と文字だけをWordの書き方（WORD_DIALECT）にする。
 *
 * Wordは図形の文字の領域からはみ出た行を表示しない（Excelは枠の外へ続けて描く）。そのため、収まらない見込みの文字は
 * 書き出す前に、余白を詰めるか、十分な大きさの別の文字枠へ移す（fitText）。
 *
 * 不変条件: 要素の並び順はWordprocessingShape・WordprocessingCanvasのスキーマ順。文字列はescapeXmlを通す。
 * 図形のIDは呼び出し側の採番に従う。同じ入力から同じXMLを作る。
 */
import type { DrawioDrawing, DrawioItem, DrawioRun, DrawioShape, DrawioText } from '../xlsx/drawio';
import { drawioElements, type DrawioDialect, type DrawioXmlOptions } from '../xlsx/drawioXml';
import { escapeXml } from './mathml';
import type { DocxParagraph } from './model';

/** 図を含む本文パーツのルート要素に加える名前空間宣言。先頭の空白を含む。 */
export const DRAWIO_NAMESPACES = ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"'
    + ' xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas"'
    + ' xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"'
    + ' xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"';
/** CSSピクセルからEMUへの換算。 */
const EMU_PER_PIXEL = 9525;
/** 文字の内側の余白（ST_Coordinate32）の最大値（EMU）。 */
const MAX_INSET = 2147483647;
/** 文字サイズに対する行の高さ。draw.ioの既定の行の高さと同じ。 */
const LINE_HEIGHT = 1.2;
/**
 * 折り返さない文字に確保する幅の、見積もり（lineWidth）に対する倍率。
 * LibreOffice Writerは折り返さない指定（wrap="none"）でも枠の幅で折り返すため、フォントの差で幅が足りないと、
 * 増えた行が隠れて文字が欠ける。
 */
const WIDTH_MARGIN = 1.08;
/**
 * 縦書きの文字に確保する長さの倍率。LibreOffice Writerは全角の縦書きを1字ずつ別の行に描き、
 * 1字ごとに行の高さ（LINE_HEIGHT）ぶん進むため、それより大きくする。
 */
const VERTICAL_MARGIN = 1.3;
/** 広げた文字枠の大きさの上限（モデル座標）。超える図は、Wordが開けない大きさになり得るため画像に戻す。 */
const MAX_BOX = 100_000;
/** 四角形・フリーフォーム以外の標準図形で、文字の領域が枠に占める割合。ここにない図形は最も狭いひし形と同じ0.5とみなす。 */
const TEXT_AREA: Record<string, number> = { rect: 1, roundRect: 1, foldedCorner: 0.8, flowChartPredefinedProcess: 0.75, ellipse: 0.7 };
/** Wordの文字サイズの範囲（半ポイント、1〜1638pt）。 */
const FONT_SIZE_RANGE = [2, 3276] as const;
/** Wordの行の高さの最大値（twip、1584pt）。 */
const MAX_LINE = 31680;

/** 描画キャンバスの枠。 */
export interface DrawioCanvas {
    /** キャンバスのid（wp:docPr）。 */
    id: number;
    /** 幅（EMU）。 */
    width: number;
    /** 高さ（EMU）。 */
    height: number;
    /** 代替テキスト。 */
    alt: string;
    /** 列・セルの左端からの距離（EMU）。中央・右揃えでは使わない。 */
    offset: number;
    /** 段落の揃え。中央・右揃え以外は左端からの距離で置く。 */
    align?: DocxParagraph['align'];
}

/** Wordの図形（wps:）の書き方。コネクタもwps:wspで、種類の要素（cNvCnPr）だけが違う。 */
const WORD_DIALECT: DrawioDialect = {
    shape: (nonVisual, textBox, properties, text) =>
        `<wps:wsp><wps:cNvPr ${nonVisual}/><wps:cNvSpPr${textBox ? ' txBox="1"' : ''}/><wps:spPr>${properties}</wps:spPr>${text || '<wps:bodyPr/>'}</wps:wsp>`,
    connector: (nonVisual, connections, properties) =>
        `<wps:wsp><wps:cNvPr ${nonVisual}/><wps:cNvCnPr>${connections}</wps:cNvCnPr><wps:spPr>${properties}</wps:spPr><wps:bodyPr/></wps:wsp>`,
    group: (nonVisual, transform, children) =>
        `<wpg:wgp><wpg:cNvPr ${nonVisual}/><wpg:cNvGrpSpPr/><wpg:grpSpPr>${transform}</wpg:grpSpPr>${children}</wpg:wgp>`,
    text: textXml
};

/**
 * 図を、段落を基準に置いた描画キャンバスにする。文字は回り込まない。場所は、呼び出し側が段落の行の高さで確保する。
 * @param drawing - 変換した図。
 * @param canvas - キャンバスの枠。画像として置く場合と同じ大きさ。
 * @param options - 図形のIDの採番・フォント・名前。代替テキストはキャンバスに書くため、要素には書かない（altは空）。
 * @returns w:drawing要素。DRAWIO_NAMESPACESを宣言したパーツの中に置く。
 * @throws Error - 文字枠が範囲（MAX_BOX）を超える場合。呼び出し側は画像へ戻す。
 */
export function drawioCanvasXml(drawing: DrawioDrawing, canvas: DrawioCanvas, options: DrawioXmlOptions): string {
    const items = drawing.items.flatMap((item): DrawioItem[] => {
        if (item.type === 'group') return [{ ...item, items: item.items.flatMap(fitText) }];
        if (item.type === 'line') return [item];
        const shapes = fitText(item);
        // 背景付きのラベルを背景と文字に分けた場合は、1つのラベルとして動かせるようまとめる。広げた文字枠は背景を含む大きさになる。
        return item.textBox && shapes.length === 2 ? [{ type: 'group', box: shapes[1].box, items: shapes }] : shapes;
    });
    const shapes = drawioElements({ ...drawing, items }, {
        widthPx: canvas.width / EMU_PER_PIXEL, heightPx: canvas.height / EMU_PER_PIXEL, sheetXPx: 0, sheetYPx: 0
    }, options, WORD_DIALECT).map((placed) => placed.xml).join('');
    const horizontal = canvas.align === 'center' || canvas.align === 'right' ? `<wp:align>${canvas.align}</wp:align>` : `<wp:posOffset>${canvas.offset}</wp:posOffset>`;
    return `<w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${canvas.id}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">`
        + `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column">${horizontal}</wp:positionH>`
        + '<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>'
        + `<wp:extent cx="${canvas.width}" cy="${canvas.height}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>`
        + `<wp:docPr id="${canvas.id}" name="${escapeXml(options.name)}" descr="${escapeXml(canvas.alt)}"/>`
        + '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
        + '<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas">'
        + `<wpc:wpc><wpc:bg/><wpc:whole/>${shapes}</wpc:wpc></a:graphicData></a:graphic></wp:anchor></w:drawing>`;
}

/**
 * 図形の文字が領域に収まるようにする。収まればそのまま、行の進む方向の余白を0にして収まれば余白を詰める。
 * それでも収まらなければ、文字だけを、図形と同じ位置に揃えた十分な大きさの文字枠へ移す（文字だけの枠は枠を広げる）。
 * @param source - 図形。
 * @returns 図形。文字を移した場合は、文字のない図形と文字枠の2つ。
 * @throws Error - 広げた枠が範囲（MAX_BOX）を超える場合。
 */
function fitText(source: DrawioShape): DrawioShape[] {
    const shape = uprightText(widenText(source));
    const { text, box } = shape;
    if (!text) return [shape];
    // 縦書きの文字は、行が枠の高さの方向に進む。
    const [boxWidth, boxHeight] = text.vertical ? [box.height, box.width] : [box.width, box.height];
    const { insets } = text;
    const [along, across] = text.vertical ? [insets.top + insets.bottom, insets.left + insets.right] : [insets.left + insets.right, insets.top + insets.bottom];
    const { geometry } = shape;
    const inner = geometry.type === 'custom' ? 1 : TEXT_AREA[geometry.name] ?? 0.5;
    const width = Math.max(0, boxWidth * inner - along);
    const widths = text.lines.map((line) => lineWidth(line, text.fontSize));
    /** 折り返しを含む文字全体の高さ。 */
    const heightAt = (available: number): number => widths.reduce((sum, value) =>
        sum + (text.wrap ? Math.max(1, Math.ceil(value / Math.max(available, text.fontSize))) : 1), 0) * text.fontSize * LINE_HEIGHT;
    const height = heightAt(width);
    const needed = safeWidth(text);
    // 1行に収まる見込みのラベルは、折り返す指定でも折り返させない。
    const oneLine = !text.wrap || (shape.textBox && widestLine(text) <= boxWidth);
    if (!oneLine || needed <= width) {
        if (height <= boxHeight * inner - across) return [shape];
        if (height <= boxHeight * inner) return [{ ...shape, text: { ...text, insets: { ...insets, ...(text.vertical ? { left: 0, right: 0 } : { top: 0, bottom: 0 }) } } }];
    }
    const fullWidth = !oneLine ? boxWidth : Math.max(boxWidth, needed + along);
    const fullHeight = Math.max(boxHeight, heightAt(fullWidth - along) + across);
    if (!(fullWidth <= MAX_BOX && fullHeight <= MAX_BOX)) throw new Error('its text is too large for a Word text box');
    const alongSide = text.align === 'l' ? 1 : text.align === 'r' ? -1 : 0;
    const acrossSide = text.anchor === 't' ? 1 : text.anchor === 'b' ? -1 : 0;
    const growAlong = (fullWidth - boxWidth) / 2;
    const growAcross = (fullHeight - boxHeight) / 2;
    // 揃えている辺が動かないよう、枠の中心を反対側へずらす。縦書き（vert270）は、文字が下から上へ、行が左から右へ進む。
    const grownBox = text.vertical
        ? growBox(shape, fullHeight, fullWidth, acrossSide * growAcross, -alongSide * growAlong)
        : growBox(shape, fullWidth, fullHeight, alongSide * growAlong, acrossSide * growAcross);
    if (isPlain(shape) && shape.textBox) return [{ ...shape, box: grownBox }];
    return [{ ...shape, text: undefined }, {
        type: 'shape', box: grownBox, rotation: shape.rotation, geometry: { type: 'preset', name: 'rect' }, textBox: true, text,
        paint: { fillAlpha: 1, strokeAlpha: 1, strokeWidth: 1, dashed: false }
    }];
}

/**
 * 塗りも線もない図形か。
 * @param shape - 図形。
 * @returns 塗りも線もなければtrue。
 */
function isPlain(shape: DrawioShape): boolean {
    return !shape.paint.fill && !shape.paint.stroke;
}

/**
 * 図形の枠の大きさを変え、中心をずらす。回転は枠の中心が軸のため、ずれは図形の向きに沿って与える。
 * @param shape - 図形。
 * @param width - 新しい幅。
 * @param height - 新しい高さ。
 * @param shiftX - 回転前の向きでの、中心の横のずれ。
 * @param shiftY - 回転前の向きでの、中心の縦のずれ。
 * @returns 新しい枠。
 */
function growBox(shape: DrawioShape, width: number, height: number, shiftX: number, shiftY: number): DrawioShape['box'] {
    const { box } = shape;
    const angle = shape.rotation * Math.PI / 180;
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    return {
        x: box.x + (box.width - width) / 2 + shiftX * cos - shiftY * sin,
        y: box.y + (box.height - height) / 2 + shiftX * sin + shiftY * cos,
        width, height
    };
}

/**
 * 1行の文字の幅を見積もる。全角は文字サイズ、幅の広い半角（英大文字・m・w・記号の一部）は0.75倍、ほかの半角は0.58倍とし、
 * 全角と半角の境目には、Writerが指定にかかわらず空ける間隔（0.25倍）を足す。
 * @param line - 1行の文字。
 * @param fontSize - 文字サイズ。
 * @returns 幅（モデル座標）。
 */
function lineWidth(line: string, fontSize: number): number {
    let width = 0;
    let previousWide: boolean | undefined;
    for (const character of line) {
        const wide = character.codePointAt(0)! >= 0x2E80;
        width += wide ? 1 : /[A-Zmw@%&]/.test(character) ? 0.75 : 0.58;
        if (previousWide !== undefined && previousWide !== wide) width += 0.25;
        previousWide = wide;
    }
    return width * fontSize;
}

/**
 * 最も長い行の幅を見積もる。
 * @param text - 文字。
 * @returns 幅（モデル座標）。
 */
function widestLine(text: DrawioText): number {
    // 行数に上限がないため、引数へ展開しない（引数の数の上限を超えないように）。
    return text.lines.reduce((widest, line) => Math.max(widest, lineWidth(line, text.fontSize)), 0);
}

/**
 * 折り返さない文字に必要な、行の進む方向の長さを、余裕（WIDTH_MARGIN・VERTICAL_MARGIN）を含めて求める。
 * @param text - 文字。
 * @returns 長さ（モデル座標）。
 */
function safeWidth(text: DrawioText): number {
    return widestLine(text) * (text.vertical ? VERTICAL_MARGIN : WIDTH_MARGIN);
}

/**
 * 折り返さない文字（折り返す指定でも1行のまま枠に入る見込みの文字を含む）に、幅の余裕を持たせる。
 * 揃えている側と反対の余白（中央揃えなら左右同じ量）を減らし、塗りも線もない文字枠ではさらに枠を同じ側へ広げる。文字の位置は変わらない。
 * 塗りのあるラベルの枠は、広げると下の線の矢印を隠すため広げない（fitTextが文字だけを別の枠へ移す）。
 * @param shape - 図形。
 * @returns 余裕を持たせた図形。必要がなければ元の図形。
 */
function widenText(shape: DrawioShape): DrawioShape {
    const { text, box } = shape;
    if (!text || text.vertical) return shape;
    if (text.wrap && widestLine(text) > box.width) return shape;
    const { left, right } = text.insets;
    const lacking = safeWidth(text) - (box.width - left - right);
    if (lacking <= 0) return shape;
    const centered = text.align === 'ctr';
    // 中央揃えでは左右の余白の差（中央からのずれ）を保つ。
    const trim = centered ? Math.min(left, right, lacking / 2) : Math.min(text.align === 'l' ? right : left, lacking);
    const insets = {
        ...text.insets,
        left: text.align === 'l' ? left : left - trim,
        right: text.align === 'r' ? right : right - trim
    };
    const grow = shape.textBox && isPlain(shape) ? lacking - trim * (centered ? 2 : 1) : 0;
    // 揃えている辺が動かないよう、枠の中心を反対側へずらす。
    const shift = centered ? 0 : text.align === 'l' ? grow / 2 : -grow / 2;
    return { ...shape, text: { ...text, insets }, box: growBox(shape, box.width + grow, box.height, shift, 0) };
}

/**
 * 左へ90度回した文字枠を、回転のない縦向きの枠と縦書きの指定（vert270）に置き換える。Wordでの見た目は同じ。
 * 文字枠を回転できないLibreOffice Writerでは、回転のままだと水平に描かれるが、縦の枠なら縦に並ぶ（全角文字は1字ずつ正立する）。余白の指定は、回転した後の辺に対する値へ移す。
 * @param shape - 図形。
 * @returns 置き換えた図形。対象外なら元の図形。
 */
function uprightText(shape: DrawioShape): DrawioShape {
    const { text, box } = shape;
    if (!text || text.vertical || !shape.textBox || shape.rotation !== 270 || shape.geometry.type !== 'preset' || shape.geometry.name !== 'rect') return shape;
    const { left, top, right, bottom } = text.insets;
    return {
        ...shape, rotation: 0,
        box: { x: box.x + (box.width - box.height) / 2, y: box.y + (box.height - box.width) / 2, width: box.height, height: box.width },
        text: { ...text, vertical: true, insets: { left: top, top: right, right: bottom, bottom: left } }
    };
}

/**
 * 図形の文字を、Wordの段落（w:txbxContent）と文字枠の設定（wps:bodyPr）にする。
 * 段落は本文の既定の段落間隔・行の高さを引き継ぐため、必ず上書きする。和欧間の自動の空きは、draw.ioにはなく幅が増えるため無効にする。
 * 行の高さを固定値にするのは、フォント固有の行の高さで文字が枠からはみ出ないようにするため。
 * @param text - 文字。
 * @param scale - モデル座標1あたりの表示上のCSSピクセル。
 * @param baseFont - フォント名のない文字に使う、本文のフォント名。
 * @returns wps:txbxとwps:bodyPrのXML。
 */
function textXml(text: DrawioText, scale: number, baseFont: string): string {
    const points = text.fontSize * scale * 0.75;
    // 半ポイント単位の切り上げで折り返しが増えないよう、切り捨てる。
    const size = Math.min(FONT_SIZE_RANGE[1], Math.max(FONT_SIZE_RANGE[0], Math.floor(points * 2 + 1e-6)));
    const line = Math.min(MAX_LINE, Math.max(1, Math.round(points * 20 * LINE_HEIGHT)));
    const font = escapeXml(text.fontFamily ?? baseFont);
    /** ランの書式（w:rPr）。スキーマ順に並べる。 */
    const properties = (run: Partial<DrawioRun>): string => `<w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}" w:cs="${font}"/>`
        + (text.bold || run.bold ? '<w:b/><w:bCs/>' : '') + (text.italic || run.italic ? '<w:i/><w:iCs/>' : '')
        + (text.strike ? '<w:strike/>' : '') + `<w:color w:val="${run.color ?? text.color}"/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`
        + (text.underline ? '<w:u w:val="single"/>' : '') + '</w:rPr>';
    const align = text.align === 'l' ? 'left' : text.align === 'r' ? 'right' : 'center';
    const paragraphs = text.lines.map((value, index) => {
        const runs = text.runs?.[index] ?? [{ text: value }];
        return `<w:p><w:pPr><w:autoSpaceDE w:val="0"/><w:autoSpaceDN w:val="0"/><w:spacing w:before="0" w:after="0" w:line="${line}" w:lineRule="exact"/><w:jc w:val="${align}"/>${properties({})}</w:pPr>`
            + runs.filter((run) => run.text).map((run) =>
                `<w:r>${properties(run)}<w:t xml:space="preserve">${escapeXml(run.text)}</w:t></w:r>`).join('') + '</w:p>';
    }).join('');
    /** 余白をEMUにし、int32の範囲へ丸める。 */
    const inset = (pixels: number): number => Math.min(MAX_INSET, Math.max(0, Math.round(pixels * scale * EMU_PER_PIXEL)));
    const { insets } = text;
    return `<wps:txbx><w:txbxContent>${paragraphs}</w:txbxContent></wps:txbx>`
        + `<wps:bodyPr rot="0" vertOverflow="overflow" horzOverflow="overflow"${text.vertical ? ' vert="vert270"' : ''} wrap="${text.wrap ? 'square' : 'none'}"`
        + ` lIns="${inset(insets.left)}" tIns="${inset(insets.top)}" rIns="${inset(insets.right)}" bIns="${inset(insets.bottom)}"`
        + ` rtlCol="0" anchor="${text.anchor}" anchorCtr="0"><a:noAutofit/></wps:bodyPr>`;
}
