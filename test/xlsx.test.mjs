/**
 * @fileoverview `--format xlsx`（Excel方眼紙）の出力を、生成されたXLSXパッケージ（ZIP内のSpreadsheetML）から検証する。
 * 実行境界: Node（node:test）。CLI を子プロセスで実行し、描画にはテスト用ブラウザーを使う。
 * 方眼紙の基本の出力は examples/xlsx-sample.md の1文書で、字下げ・表・画像・リンク・脚注などのパターンをすべてこの文書で確かめる。
 * 例外として、サンプルに入れると印刷が数百ページになるExcelの上限を超える入力だけを、画像を含む別の1文書にまとめる。
 * `--xlsx-drawio-shapes`（draw.io の図をExcelの図形にする）は、テスト内で組み立てた .drawio.svg を使う別の文書で確かめる。
 * `npm run test:run`では他のテストファイルの後に単独で実行する。上限の文書（17000列の表）の描画が重く、並行して実行すると
 * 時間制限のあるテスト（merge・pdf・docx）を負荷で失敗させるため。
 * 回帰リスク: 字下げが列のずれにならない（構造の深さと列の対応の崩れ）、表の列のマス数・結合・罫線・セル内改行の崩れ、
 * `001`などの文字列の数値化、画像の欠落・位置ずれ・中身の差し替わり、リンク・改ページ・印刷設定の欠落、不正なXML、
 * 出力の再現性（同じ入力から同じバイト列）と標準出力への書き出しの崩れ。
 */
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { browserPath, concurrency, needsBrowser, readZip, run, runWithoutBrowser, withDirectory, writeFiles } from './helpers.mjs';

/** 検証に使うサンプル文書。 */
const sample = fileURLToPath(new URL('../examples/xlsx-sample.md', import.meta.url));
/** サンプル文書が参照する画像。 */
const sampleImage = fileURLToPath(new URL('../examples/images/xlsx-sample-chart.png', import.meta.url));

/**
 * サンプル文書と画像を、一時ディレクトリへ examples と同じ相対配置で写す。
 * @param {string} directory - 一時ディレクトリ。
 */
async function copySample(directory) {
  await mkdir(path.join(directory, 'docs', 'images'), { recursive: true });
  await copyFile(sample, path.join(directory, 'docs', 'xlsx-sample.md'));
  await copyFile(sampleImage, path.join(directory, 'docs', 'images', 'xlsx-sample-chart.png'));
}

/**
 * XMLの各パーツが整形式であることを、ブラウザーのXMLパーサーで確かめる。Excelは不正なXMLを開けない。
 * @param {Map<string, Buffer>} parts - XLSXのパーツ。
 */
async function assertWellFormed(parts) {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  try {
    const page = await browser.newPage();
    const xmlParts = [...parts].filter(([name]) => /\.(?:xml|rels)$/.test(name)).map(([name, data]) => [name, data.toString('utf8')]);
    const errors = await page.evaluate((items) => items.flatMap(([name, xml]) => {
      const error = new DOMParser().parseFromString(xml, 'application/xml').querySelector('parsererror');
      return error ? [`${name}: ${error.textContent}`] : [];
    }), xmlParts);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

/**
 * XMLの文字参照を戻す。
 * @param {string} text - XMLの文字列。
 * @returns {string} 戻した文字列。
 */
function decode(text) {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

/**
 * シートのセルを番地ごとに読む。
 * @param {string} xml - sheet1.xml。
 * @returns {Map<string, {style: number, type: string | undefined, text: string, xml: string}>} 番地からセルへの対応。
 */
function readCells(xml) {
  const cells = new Map();
  for (const match of xml.matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>(.*?)<\/c>)/gs)) {
    const style = Number(/ s="(\d+)"/.exec(match[2])?.[1] ?? 0);
    const type = / t="([^"]+)"/.exec(match[2])?.[1];
    const text = decode([...(match[3] ?? '').matchAll(/<t[^>]*>(.*?)<\/t>/gs)].map((part) => part[1]).join(''));
    cells.set(match[1], { style, type, text, xml: match[3] ?? '' });
  }
  return cells;
}

/**
 * 書式の番号から、cellXfs・フォント・罫線・背景のXMLを引く。
 * @param {string} xml - styles.xml。
 * @returns {(style: number) => {xf: string, font: string, border: string, fill: string}} 書式の参照。
 */
function styleReader(xml) {
  /** 親要素の子を順に取り出す。 */
  const list = (tag, child) => [...(new RegExp(`<${tag} count="\\d+">(.*?)</${tag}>`, 's').exec(xml)?.[1] ?? '')
    .matchAll(new RegExp(`<${child}(?:\\s[^>]*?)?(?:/>|>.*?</${child}>)`, 'gs'))].map((match) => match[0]);
  const xfs = list('cellXfs', 'xf');
  const fonts = list('fonts', 'font');
  const borders = list('borders', 'border');
  const fills = list('fills', 'fill');
  return (style) => {
    const xf = xfs[style];
    /** xfの属性の番号を読む。 */
    const id = (name) => Number(new RegExp(` ${name}="(\\d+)"`).exec(xf)?.[1] ?? 0);
    return { xf, font: fonts[id('fontId')], border: borders[id('borderId')], fill: fills[id('fillId')] };
  };
}

/**
 * 番地の列名を返す。
 * @param {string} ref - 番地（A1形式）。
 * @returns {string} 列名。
 */
function columnOf(ref) {
  return /^[A-Z]+/.exec(ref)[0];
}

/**
 * 文字列を持つセルの番地を探す。目次にも同じ見出しの文字列があるため、探し始める行を指定できる。
 * @param {Map<string, {text: string}>} cells - セル。
 * @param {string} text - 完全に一致する文字列。
 * @param {number} [after] - この行（1始まり）より後ろだけを探す。既定は0（すべて）。
 * @returns {string} 番地。見つからなければ例外。
 */
function find(cells, text, after = 0) {
  const found = [...cells].find(([ref, cell]) => cell.text === text && rowOf(ref) > after);
  assert.ok(found, `cell with ${JSON.stringify(text)} is missing`);
  return found[0];
}

/**
 * 番地の文字列を確かめる。
 * @param {Map<string, {text: string}>} cells - セル。
 * @param {string} ref - 番地。
 * @param {string} text - 期待する文字列。
 */
function expectCell(cells, ref, text) {
  assert.equal(cells.get(ref)?.text, text, `${ref} should be ${JSON.stringify(text).slice(0, 80)}`);
}

/**
 * 番地の行番号を返す。
 * @param {string} ref - 番地。
 * @returns {number} 行番号（1始まり）。
 */
function rowOf(ref) {
  return Number(/\d+$/.exec(ref)[0]);
}

/**
 * XMLの属性値・文字列として書けるようにエスケープする。
 * @param {string} value - 値。
 * @returns {string} エスケープした値。
 */
function escapeAttribute(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * draw.ioと同じ方法（encodeURIComponent→raw deflate→Base64）で、ページ・stencilのXMLを圧縮する。
 * @param {string} xml - XML。
 * @returns {string} Base64の文字列。
 */
function compressDrawio(xml) {
  return deflateRawSync(Buffer.from(encodeURIComponent(xml))).toString('base64');
}

/**
 * セルの並びからmxGraphModelのXMLを作る。レイヤー（0・1）は自動で加える。
 * @param {string[]} cells - mxCell要素のXML。
 * @returns {string} mxGraphModelのXML。
 */
function graphModel(cells) {
  return `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel>`;
}

/**
 * draw.ioのSVG（*.drawio.svg）を作る。ルートのcontent属性に図のファイルを持ち、ブラウザーで画像として表示できる矩形を描く。
 * @param {string[]} diagrams - 各ページの中身（mxGraphModelのXML、または圧縮した文字列）。
 * @param {{width: number, height: number, x?: number, y?: number}} view - SVGのviewBox。
 * @returns {string} SVG文書。
 */
function drawioSvg(diagrams, view) {
  const file = `<mxfile host="test">${diagrams.map((diagram, index) => `<diagram id="p${index}" name="Page-${index + 1}">${diagram}</diagram>`).join('')}</mxfile>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${view.width}" height="${view.height}"`
    + ` viewBox="${view.x ?? 0} ${view.y ?? 0} ${view.width} ${view.height}" content="${escapeAttribute(file)}">`
    + `<rect x="${view.x ?? 0}" y="${view.y ?? 0}" width="${view.width}" height="${view.height}" fill="#ccddee"/></svg>`;
}

/**
 * mxCell要素のXMLを作る。
 * @param {Record<string, string>} attributes - mxCellの属性。
 * @param {string} geometry - mxGeometry要素のXML。
 * @returns {string} mxCell要素のXML。
 */
function mxCell(attributes, geometry) {
  const text = Object.entries(attributes).map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`).join('');
  return `<mxCell${text}>${geometry}</mxCell>`;
}

/**
 * 頂点のmxGeometryのXMLを作る。
 * @param {number} x - 左。
 * @param {number} y - 上。
 * @param {number} width - 幅。
 * @param {number} height - 高さ。
 * @returns {string} mxGeometry要素のXML。
 */
function box(x, y, width, height) {
  return `<mxGeometry x="${x}" y="${y}" width="${width}" height="${height}" as="geometry"/>`;
}

/** 辺のmxGeometryのXML（経由点なし）。 */
const EDGE_GEOMETRY = '<mxGeometry relative="1" as="geometry"/>';

/**
 * 描画パーツの最上位の配置（画像のoneCellAnchor、draw.ioの図の要素のabsoluteAnchor）を読む。
 * @param {string} drawing - drawing1.xml。
 * @returns {Array<{anchor: string, column: number | undefined, columnOffset: number | undefined, row: number | undefined,
 *   x: number | undefined, y: number | undefined, cx: number, cy: number, kind: string, name: string, descr: string,
 *   diagram: number | undefined, xml: string}>} 配置。anchorは配置の要素名、column・rowはoneCellAnchorのセル、x・yはabsoluteAnchorの位置（EMU）。
 *   kindは最上位の要素の種類（pic・sp・cxnSp・grpSp）、diagramは名前（draw.io N ...）の図の番号。
 */
function readAnchors(drawing) {
  return [...drawing.matchAll(/<xdr:(oneCellAnchor|absoluteAnchor)>(.*?)<\/xdr:\1>/gs)].map((match) => {
    const xml = match[2];
    const first = /<xdr:cNvPr id="\d+" name="([^"]*)"(?: descr="([^"]*)")?/.exec(xml);
    const diagram = /^draw\.io (\d+) /.exec(first[1])?.[1];
    /** 数値の属性・要素を読む。なければundefined。 */
    const number = (pattern) => { const found = pattern.exec(xml); return found ? Number(found[1]) : undefined; };
    return {
      anchor: match[1],
      column: number(/<xdr:col>(\d+)<\/xdr:col>/), columnOffset: number(/<xdr:colOff>(\d+)<\/xdr:colOff>/), row: number(/<xdr:row>(\d+)<\/xdr:row>/),
      x: number(/<xdr:pos x="(-?\d+)"/), y: number(/<xdr:pos x="-?\d+" y="(-?\d+)"/),
      cx: Number(/<xdr:ext cx="(\d+)"/.exec(xml)[1]), cy: Number(/<xdr:ext cx="\d+" cy="(\d+)"/.exec(xml)[1]),
      kind: /<xdr:(pic|grpSp|sp|cxnSp)\b/.exec(xml)[1], name: first[1], descr: decode(first[2] ?? ''),
      diagram: diagram === undefined ? undefined : Number(diagram), xml
    };
  });
}

/**
 * 最上位の配置を、文書の画像1つごとにまとめる。画像はそのまま1件、draw.ioの図は同じ図の番号の連続した配置を1件にする。
 * @param {ReturnType<typeof readAnchors>} anchors - 最上位の配置。
 * @returns {Array<{kind: string, descr: string, anchors: ReturnType<typeof readAnchors>, xml: string}>} 画像ごとの配置。
 *   kindは画像ならpic、図形にした図ならshapes。descrは画像・図の最初の要素の代替テキスト。xmlは図のすべての配置のXML。
 */
function readFigures(anchors) {
  const figures = [];
  for (const anchor of anchors) {
    const last = figures.at(-1);
    if (anchor.diagram !== undefined && last?.diagram === anchor.diagram) {
      last.anchors.push(anchor);
      last.xml += anchor.xml;
    } else {
      figures.push({ kind: anchor.diagram === undefined ? 'pic' : 'shapes', diagram: anchor.diagram, descr: anchor.descr, anchors: [anchor], xml: anchor.xml });
    }
  }
  return figures;
}

/**
 * 図のXMLからコネクタ（cxnSp）のXMLを集める。
 * @param {string} xml - 図のすべての配置のXML。
 * @returns {string[]} cxnSp要素のXML。
 */
function connectorsOf(xml) {
  return [...xml.matchAll(/<xdr:cxnSp\b.*?<\/xdr:cxnSp>/gs)].map((match) => match[0]);
}

/**
 * 要素の枠（xfrmのoffとext、EMU）を読む。
 * @param {string} xml - 要素のXML。最初のxfrmを読む。
 * @returns {{x: number, y: number, cx: number, cy: number}} 枠。
 */
function frameOf(xml) {
  const [, x, y, cx, cy] = /<a:xfrm\b[^>]*><a:off x="(-?\d+)" y="(-?\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(xml).map(Number);
  return { x, y, cx, cy };
}

/**
 * draw.ioの図の要素のXMLから、文字を持つ図形のXMLを探す。
 * @param {string} xml - 図のすべての配置のXML（readFiguresのxml）。
 * @param {string} text - 図形の最初の段落の文字。
 * @returns {string} sp要素のXML。見つからなければ例外。
 */
function shapeWithText(xml, text) {
  const found = [...xml.matchAll(/<xdr:sp\b.*?<\/xdr:sp>/gs)].map((match) => match[0])
    .find((shape) => decode(/<a:t>(.*?)<\/a:t>/s.exec(shape)?.[1] ?? '') === text);
  assert.ok(found, `a shape with ${JSON.stringify(text)} is missing`);
  return found;
}

describe('xlsx', { concurrency }, () => {
  /**
   * サンプル文書を XLSX にし、セル配置・書式・画像・リンク・印刷設定を確かめる。拡張子からの形式判定（-o *.xlsx）と、
   * 標準出力（--format xlsx -o -）を並行して行い、両者のバイト列が一致する（再現性と標準出力の経路）ことも確かめる。
   * indent: 見出しh(n)は(n-1)列目、本文は直前の見出しの1列右、リストは記号を親の本文と同じ列・文章をその1列右、
   *   入れ子・番号付き・リストの続きの段落・引用（縦罫線）・引用内のリスト・リスト内のコードと表が、構造の深さどおりの列に出ること。
   * table: 列のマス数による結合、見出し行の太字と背景、文字揃え、セル内改行（行の高さ2倍と折り返し指定）、
   *   `001`・`1/2`・`1e3`が文字列のまま、colspan・rowspan の結合、罫線。
   * image: 段落の画像・文中の画像・リスト内の画像・表のセル内の画像・SVG・Mermaid・数式（行内・独立）がすべて画像として
   *   想定の列・行に置かれ、PNG は元のファイルと同じバイト列であること、画像が占める行数だけ後続の行が下がること。
   * misc: 改行（<br>）ごとの行、コードの行頭空白の保持と背景、水平線、脚注、文書内・外部リンク、改ページ、印刷範囲、用紙。
   * review: リストの中の見出しが後続の本文の列をずらさない、10段の入れ子、行ごとの別々のリンク（警告しない）、表のセルのリンク、
   *   入れ子の表の平坦化と警告、表の直後の脚注の前の空行が1行、表のセルの画像。
   */
  test('the sample document maps to grid cells, tables, and images', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      await copySample(directory);
      const [result, stdout] = await Promise.all([
        run(['docs/xlsx-sample.md', '-o', 'out/xlsx-sample.xlsx', '--json'], { cwd: directory }),
        run(['docs/xlsx-sample.md', '--format', 'xlsx', '-o', '-'], { cwd: directory })
      ]);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(stdout.code, 0, stdout.stderr);
      const bytes = await readFile(path.join(directory, 'out', 'xlsx-sample.xlsx'));
      assert.ok(bytes.equals(stdout.bytes), 'the file and stdout outputs differ');
      // 1行に外部リンクと文書内リンクがある行、入れ子の表の平坦化、2つのリンクを持つ表のセルだけが警告になる
      // （段落の行ごとに別のリンクは、行ごとに付けられるため警告しない）。
      assert.deepEqual(JSON.parse(result.stdout).results[0].warnings,
        ['A line has more than one link; only the first link was kept because an Excel cell holds one hyperlink.',
          'A table inside a table cell was flattened into text lines.',
          'A table cell has more than one link; only the first link was kept because an Excel cell holds one hyperlink.']);

      const parts = readZip(bytes);
      await assertWellFormed(parts);
      for (const name of ['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels',
        'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/_rels/sheet1.xml.rels', 'xl/drawings/drawing1.xml']) {
        assert.ok(parts.has(name), `missing part ${name}`);
      }
      const sheet = parts.get('xl/worksheets/sheet1.xml').toString('utf8');
      const cells = readCells(sheet);
      const style = styleReader(parts.get('xl/styles.xml').toString('utf8'));
      /** 番地の文字列を確かめる。 */
      const expectText = (ref, text) => assert.equal(cells.get(ref)?.text, text, `${ref} should be ${JSON.stringify(text)}`);

      // 見出しと本文の字下げ。
      expectText('A1', '設計書サンプル');
      assert.match(style(cells.get('A1').style).font, /<b\/>/);
      expectText('B18', '字下げのパターン');
      expectText('C19', '見出し2の下の本文です。');
      expectText('C21', '箇条書き');
      // <br>は行を分け、長い段落は折り返さず1つのセルに入る。
      assert.match(cells.get('B14').text, /^この文書は Excel 方眼紙への出力を確認するためのサンプルです。太字、斜体、/);
      expectText('B15', '改行を含む段落の1行目');
      expectText('B16', '改行を含む段落の2行目');
      // 箇条書き: 記号は親の本文と同じ列、文章はその1列右。入れ子ごとに1列ずつ右へずれる。
      for (const [ref, text] of [['D22', '•'], ['E22', '第1階層の項目'], ['E23', '◦'], ['F23', '第2階層の項目'], ['F24', '▪'],
        ['G24', '第3階層の項目'], ['E25', '◦'], ['F25', '第2階層の2つ目'], ['D26', '•'], ['E26', '第1階層の2つ目'], ['E27', '項目の続きの段落です。']]) {
        expectText(ref, text);
      }
      // 番号付きリスト: 開始番号と入れ子の番号。
      for (const [ref, text] of [['D30', '3.'], ['E30', '開始番号が3の項目'], ['D31', '4.'], ['E32', '1.'], ['F32', '入れ子の番号付き項目'],
        ['E33', '2.'], ['F33', '入れ子の2つ目']]) {
        expectText(ref, text);
      }
      expectText('E36', '☑ 完了した作業');
      expectText('E37', '☐ 未完了の作業');
      // 引用: 1段ごとに1列右へずれ、左に縦罫線を付ける。引用の中のリストも同じ規則。
      expectText('E40', '第1階層の引用です。');
      expectText('F41', '第2階層の引用です。');
      expectText('E42', '•');
      expectText('F42', '引用の中の項目');
      for (const ref of ['E40', 'F41', 'F42']) assert.match(style(cells.get(ref).style).border, /<left style="(?:thin|medium)">/);
      // リストの中のコードと表は、項目の文章と同じ列から始まる。コードの行頭の空白は文字のまま残る。
      expectText('E47', 'function hello(name: string) {');
      expectText('E48', '    return `Hello, ${name}`;');
      assert.ok(style(cells.get('E47').style).fill.includes('patternType="solid"'), 'code has a background');
      expectText('E51', 'キー');
      expectText('H52', 'strict');

      // 表: 列のマス数で結合し、全セルに罫線を付ける。
      const merges = [...sheet.matchAll(/<mergeCell ref="([^"]+)"\/>/g)].map((match) => match[1]);
      for (const range of ['E51:G51', 'H51:J51', 'C55:K55', 'L55:R55', 'S55:U55', 'C57:K57', 'L57:R57', 'S57:U57',
        'C60:F60', 'G60:M60', 'C61:F62', 'G61:H61', 'I61:M61', 'C65:O65', 'P65:U65']) {
        assert.ok(merges.includes(range), `merge ${range} is missing`);
      }
      expectText('C55', '項目');
      expectText('L55', '説明');
      expectText('S55', '数値');
      const header = style(cells.get('C55').style);
      assert.match(header.font, /<b\/>/);
      assert.match(header.fill, /patternType="solid"/);
      assert.match(header.border, /<left style="thin">.*<right style="thin">.*<top style="thin">.*<bottom style="thin">/);
      assert.match(style(cells.get('L56').style).xf, /horizontal="center"/);
      assert.match(style(cells.get('S56').style).xf, /horizontal="right"/);
      // 数値・日付に見える文字列は、インライン文字列のまま（Excelが変換しない）。
      for (const [ref, text] of [['S56', '001'], ['S57', '1/2'], ['S58', '1e3']]) {
        expectText(ref, text);
        assert.equal(cells.get(ref).type, 'inlineStr');
      }
      // セル内の改行は1つのセルの中で改行し、行の高さを方眼2行分にする。
      expectText('L57', '文字サイズ\n（ポイント単位）');
      assert.match(style(cells.get('L57').style).xf, /wrapText="1"/);
      assert.match(sheet, /<row r="57" ht="36" customHeight="1">/);
      assert.match(cells.get('L58').xml, /<r><rPr><b\/>.*?<t xml:space="preserve">太字<\/t><\/r>/);
      expectText('G60', '結合した見出し');
      expectText('C61', '縦に結合');
      expectText('P65', 'セルの中の画像');
      assert.match(sheet, /<row r="65" ht="(\d+)" customHeight="1">/);
      assert.ok(Number(/<row r="65" ht="(\d+)"/.exec(sheet)[1]) >= 90, 'the row is as tall as the image in the cell');

      // 画像: 置いた位置（0始まりの列・行）、寸法、代替テキスト、中身。
      const drawing = parts.get('xl/drawings/drawing1.xml').toString('utf8');
      const drawingRels = parts.get('xl/drawings/_rels/drawing1.xml.rels').toString('utf8');
      const anchors = [...drawing.matchAll(/<xdr:col>(\d+)<\/xdr:col><xdr:colOff>(\d+)<\/xdr:colOff><xdr:row>(\d+)<\/xdr:row><xdr:rowOff>(\d+)<\/xdr:rowOff><\/xdr:from><xdr:ext cx="(\d+)" cy="(\d+)"\/>.*?descr="([^"]*)".*?r:embed="(rId\d+)"/gs)]
        .map((match) => ({
          column: Number(match[1]), columnOffset: Number(match[2]), row: Number(match[3]), rowOffset: Number(match[4]),
          width: Number(match[5]) / 9525, height: Number(match[6]) / 9525, alt: decode(match[7]),
          target: new RegExp(`Id="${match[8]}" Type="[^"]+/image" Target="\\.\\./([^"]+)"`).exec(drawingRels)?.[1]
        }));
      assert.equal(anchors.length, 9);
      const sourcePng = await readFile(sampleImage);
      /** 代替テキストで画像を探す。 */
      const image = (alt) => {
        const found = anchors.find((anchor) => anchor.alt === alt);
        assert.ok(found, `image ${alt} is missing`);
        return found;
      };
      // 表のセルの画像は、罫線を隠さないようセルの内側へずらす。
      assert.deepEqual(pick(image('表の中の画像')), { column: 2, row: 64, width: 240, height: 120 });
      assert.ok(image('表の中の画像').columnOffset > 0 && image('表の中の画像').rowOffset > 0);
      // 段落の画像は直前の文字の行の次の行に置き、画像の高さ（120px = 5行）だけ後続の行が下がる。
      assert.deepEqual(pick(image('棒グラフ')), { column: 2, row: 68, width: 240, height: 120 });
      expectText('C68', '段落だけの画像:');
      expectText('C74', '文章の途中の画像  の後ろにも文章が続きます。');
      assert.deepEqual(pick(image('小さい棒グラフ')), { column: 2, row: 74, width: 240, height: 120 });
      expectText('C80', '•');
      expectText('D80', 'リストの中の画像');
      assert.deepEqual(pick(image('リストの中の棒グラフ')), { column: 3, row: 80, width: 240, height: 120 });
      for (const alt of ['表の中の画像', '棒グラフ', '小さい棒グラフ', 'リストの中の棒グラフ', '最後の表の画像']) {
        assert.ok(parts.get(`xl/${image(alt).target}`).equals(sourcePng), `${alt} is embedded byte-for-byte`);
      }
      // SVG・Mermaid・数式は描画結果のPNGになる。独立数式は本文幅ではなく式の幅で撮る。
      const svg = anchors.find((anchor) => anchor.alt === '' && anchor.width === 160 && anchor.height === 60);
      assert.ok(svg, 'inline SVG image is missing');
      const mermaid = image('Mermaid diagram');
      const inlineMath = image('E = mc^2');
      const displayMath = image('\\int_0^1 x^2\\,dx = \\frac{1}{3}');
      assert.ok(displayMath.width < 300, `display math is cropped to the formula (${displayMath.width}px)`);
      for (const anchor of [svg, mermaid, inlineMath, displayMath]) {
        assert.equal(anchor.column, 2);
        assert.equal(parts.get(`xl/${anchor.target}`).readUInt32BE(0), 0x89504E47, `${anchor.alt} is a PNG`);
      }
      assert.ok(svg.row > 80 && mermaid.row > svg.row && inlineMath.row > mermaid.row && displayMath.row > inlineMath.row, 'images keep the document order');
      const mathText = find(cells, '行内の数式  と独立した数式:');
      assert.equal(columnOf(mathText), 'C');
      assert.equal(inlineMath.row, rowOf(mathText), 'inline math follows the text row');

      // コードブロック、水平線、脚注、改ページ。Mermaidの高さによって行は変わり得るため、列と順序で確かめる。
      const code = find(cells, '最上位のコード');
      assert.equal(columnOf(code), 'C');
      expectText(`C${rowOf(code) + 1}`, '    4文字の字下げは文字のまま残る');
      expectText(`C${rowOf(code) + 2}`, '        8文字の字下げ');
      assert.ok(cells.has(`AB${rowOf(code)}`), 'the code background reaches the page width');
      const rule = rowOf(code) + 3;
      assert.match(style(cells.get(`C${rule}`).style).border, /<bottom style="thin">/);
      const footnoteRef = find(cells, '脚注を含む文です[1]。');
      assert.equal(columnOf(footnoteRef), 'C');
      assert.equal(rowOf(footnoteRef), rule + 1);
      const afterBreak = find(cells, '改ページの後', rowOf(footnoteRef));
      assert.equal(columnOf(afterBreak), 'B');
      assert.match(sheet, new RegExp(`<rowBreaks count="1" manualBreakCount="1"><brk id="${rowOf(afterBreak) - 1}" max="16383" man="1"/></rowBreaks>`));
      // 改ページの後の節（見出し2、本文はC列）: リストの中の見出しはリストの深さだけ右へずれるが、
      // リストを抜けた後の本文の列は変えない。入れ子の深さに上限はなく、10段の引用は10列右（M列）になる。
      const listHeading = find(cells, 'リストの中の見出し', rowOf(afterBreak));
      assert.equal(columnOf(listHeading), 'E');
      const afterList = find(cells, 'リストの後の本文は、リストの中の見出しに関係なく見出し2の下の列に戻ります。');
      assert.equal(columnOf(afterList), 'C');
      assert.equal(columnOf(find(cells, '十段の入れ子の引用です。')), 'M');
      // 入れ子の表は、外側のセルの中の行（セルを「 | 」でつなぐ）になる。
      assert.equal(columnOf(find(cells, '外側の表\n内側1 | 内側2')), 'C');
      // 表の直後の脚注: 表の最後の行と脚注の間の空行は1行だけ。脚注は本文の出現順に番号を振る。
      const noted = find(cells, '表の直後の脚注[2]');
      assert.deepEqual(pick(image('最後の表の画像')), { column: 9, row: rowOf(noted) - 1, width: 240, height: 120 });
      assert.ok(image('最後の表の画像').rowOffset > 0, 'the image is below the text in the cell');
      const footnote = find(cells, '脚注の本文です。');
      assert.equal(columnOf(footnote), 'B');
      expectText(`A${rowOf(footnote)}`, '[1]');
      assert.equal(rowOf(footnote), rowOf(noted) + 2);
      expectText(`A${rowOf(footnote) + 1}`, '[2]');
      expectText(`B${rowOf(footnote) + 1}`, '表の直後に置いた脚注です。');

      // リンク: 外部リンクは関係ID、目次は見出しのセルへのシート内リンク。
      const sheetRels = parts.get('xl/worksheets/_rels/sheet1.xml.rels').toString('utf8');
      const external = /<hyperlink ref="B14" r:id="(rId\d+)"\/>/.exec(sheet)?.[1];
      assert.ok(external, 'external hyperlink is missing');
      assert.match(sheetRels, new RegExp(`Id="${external}" Type="[^"]+/hyperlink" Target="https://example.com/" TargetMode="External"`));
      expectText('C4', '字下げのパターン');
      assert.match(sheet, /<hyperlink ref="C4" location="'設計書サンプル'!B18"\/>/);
      assert.match(sheet, new RegExp(`<hyperlink ref="C13" location="'設計書サンプル'!${afterBreak}"/>`));
      // <br>で分けた行は、行ごとにその行のリンク先を付ける。表のセルのリンクも付く。
      /** セルに付いた外部リンクの飛び先を返す。 */
      const linkOf = (ref) => {
        const id = new RegExp(`<hyperlink ref="${ref}" r:id="(rId\\d+)"/>`).exec(sheet)?.[1];
        assert.ok(id, `hyperlink on ${ref} is missing`);
        return new RegExp(`Id="${id}" [^>]*Target="([^"]+)"`).exec(sheetRels)?.[1];
      };
      const firstLink = find(cells, '1行目のリンク');
      expectText(`C${rowOf(firstLink) + 1}`, '2行目のリンク');
      assert.equal(linkOf(firstLink), 'https://example.com/1');
      assert.equal(linkOf(`C${rowOf(firstLink) + 1}`), 'https://example.com/2');
      assert.equal(linkOf(find(cells, '表のセルのリンク\n2つ目のリンク')), 'https://example.com/table');

      // 印刷設定: A4縦（番号のある用紙は番号だけ）、既定のフッター（ページ番号）、使用範囲の印刷範囲、方眼の行・列。
      assert.match(sheet, /<pageSetup paperSize="9" orientation="portrait"\/>/);
      assert.match(sheet, /<oddFooter>&amp;C&amp;6&amp;P\/&amp;N<\/oddFooter>/);
      assert.match(sheet, /<sheetFormatPr defaultRowHeight="18" customHeight="1"\/><cols><col min="1" max="16384" width="2.75" customWidth="1"\/><\/cols>/);
      assert.match(parts.get('xl/workbook.xml').toString('utf8'),
        /<sheet name="設計書サンプル" sheetId="1" r:id="rId1"\/>.*<definedName name="_xlnm.Print_Area" localSheetId="0">'設計書サンプル'!\$A\$1:\$AB\$\d+<\/definedName>/);
    });
  });

  /**
   * 用紙・向き・ヘッダーの設定がExcelのページ設定へ写ることを、同じサンプル文書で確かめる。
   * A1はExcelの用紙番号がないため寸法だけで、B5は番号だけで指定する。ヘッダーの`&`は`&&`へ、`{page}`は`&P`へ変える。
   * 数字で始まるヘッダーは、文字サイズの指定と数字が続かないよう区切る。
   * B5の実行では`--title`も指定し、シート名から`:/[]*?\`を除いて31文字までにすることを確かめる。
   */
  test('page settings map to the Excel page setup', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      await copySample(directory);
      await writeFiles(directory, {
        'a1.json': JSON.stringify({ pdf: { format: 'A1', orientation: 'landscape', header: 'R&D {page}', headerAlign: 'right', footer: '' } }),
        'b5.json': JSON.stringify({ pdf: { format: 'B5', header: '2026 report', footer: '' } })
      });
      const [a1, b5] = await Promise.all([
        run(['docs/xlsx-sample.md', '--format', 'xlsx', '-o', 'a1.xlsx', '--config', 'a1.json'], { cwd: directory }),
        run(['docs/xlsx-sample.md', '--format', 'xlsx', '-o', 'b5.xlsx', '--config', 'b5.json', '--title', `設計:書/[版]*?\\ ${'0123456789'.repeat(3)}0`], { cwd: directory })
      ]);
      assert.equal(a1.code, 0, a1.stderr);
      assert.equal(b5.code, 0, b5.stderr);
      const a1Sheet = readZip(await readFile(path.join(directory, 'a1.xlsx'))).get('xl/worksheets/sheet1.xml').toString('utf8');
      assert.match(a1Sheet, /<pageSetup paperHeight="841mm" paperWidth="594mm" orientation="landscape"\/>/);
      assert.match(a1Sheet, /<headerFooter><oddHeader>&amp;R&amp;6R&amp;&amp;D &amp;P<\/oddHeader><\/headerFooter>/);
      const b5Parts = readZip(await readFile(path.join(directory, 'b5.xlsx')));
      const b5Sheet = b5Parts.get('xl/worksheets/sheet1.xml').toString('utf8');
      assert.match(b5Parts.get('xl/workbook.xml').toString('utf8'), /<sheet name="設計書版 01234567890123456789012345" sheetId="1"/);
      assert.match(b5Sheet, /<pageSetup paperSize="13" orientation="portrait"\/>/);
      assert.match(b5Sheet, /<oddHeader>&amp;L&amp;6&amp;&quot;-,Regular&quot;2026 report<\/oddHeader>/);
    });
  });

  /**
   * サンプル文書に入れられない上限の入力を、画像を含む1つの文書でまとめて確かめる（サンプルに入れると印刷が数百ページになり、
   * 警告も常に出るため）。
   * - 40000字の段落が32767字に切り詰められ、警告されること。
   * - 50000字のコードの行が切り詰められ、背景が本文幅で止まること（長い行のために書式だけのセルを増やさない）。
   * - Excelの最終列（XFD）を超える17000列の表が、XFDより右に何も書かず警告されること
   *   （範囲外の番地が1つでもあるとExcelがファイルを開けない）。セル・結合・リンク・使用範囲・印刷範囲・画像のすべてで確かめる。
   * - 空の文書（標準入力の空文字。他のパターンと1つの文書にまとめられないため、ファイルを作らずに渡す）が開けるパッケージになり、
   *   印刷範囲が用紙の本文幅（A4縦でAB列）まで広がること（右へはみ出す文字を途中で切らないための規則の回帰を検出する）。
   * - 画像: 上限の内側の画像は元のファイルと同じバイト列で置かれ、表の上限の外側のセルの画像は置かれないこと。
   *   なお外側のセルの画像は、描画位置がページから遠く撮影できないため、抽出の段階で代替テキストになる（DOCXと同じ既存の動作）。
   *   そのため画像が置かれないことは上限の処理の検証にはならず、上限の処理はセルとXFDの検査で確かめる。
   *   読めない画像は代替テキストのセルにして警告すること（終了コード0）。
   */
  test('content beyond the Excel sheet limits is not written', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      await copySample(directory);
      await writeFiles(directory, {
        'docs/limits.md': [
          '# 上限',
          '',
          '![上限の内側の画像](images/xlsx-sample-chart.png)',
          '',
          '![読めない画像](missing.png)',
          '',
          'あ'.repeat(40000),
          '',
          '```text',
          'a'.repeat(50000),
          '```',
          '',
          `<table><tr>${'<td>x</td>'.repeat(17000)}<td><img src="images/xlsx-sample-chart.png" alt="上限の外側の画像"></td></tr></table>`,
          ''
        ].join('\n')
      });
      const [result, empty] = await Promise.all([
        run(['docs/limits.md', '--format', 'xlsx', '--json'], { cwd: directory }),
        run(['-', '--format', 'xlsx', '-o', 'empty.xlsx'], { cwd: directory, input: '' })
      ]);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(empty.code, 0, empty.stderr);
      const emptyParts = readZip(await readFile(path.join(directory, 'empty.xlsx')));
      await assertWellFormed(emptyParts);
      assert.match(emptyParts.get('xl/workbook.xml').toString('utf8'), /'[^']+'!\$A\$1:\$AB\$1</);

      const warnings = JSON.parse(result.stdout).results[0].warnings;
      for (const expected of [
        'An image could not be loaded and was replaced by its alternative text: missing.png',
        'A cell text longer than 32767 characters was truncated.',
        'A table is wider than the Excel limit of 16384 columns; its columns were narrowed.',
        'Content beyond the Excel limit of 16384 columns or 1048576 rows was not written.'
      ]) assert.ok(warnings.some((warning) => warning.startsWith(expected)), `warning ${JSON.stringify(expected)} is missing: ${JSON.stringify(warnings)}`);
      assert.equal(warnings.filter((warning) => warning.startsWith('Content beyond')).length, 1, 'the limit warning is reported once');

      const parts = readZip(await readFile(path.join(directory, 'docs', 'limits.xlsx')));
      await assertWellFormed(parts);
      const sheet = parts.get('xl/worksheets/sheet1.xml').toString('utf8');
      const cells = readCells(sheet);

      // 画像: 内側の画像だけが置かれ、中身は元のファイルと同じ。読めない画像は代替テキストのセル。
      const drawing = parts.get('xl/drawings/drawing1.xml').toString('utf8');
      const placed = [...drawing.matchAll(/<xdr:col>(\d+)<\/xdr:col>.*?<xdr:row>(\d+)<\/xdr:row>.*?descr="([^"]*)"/gs)]
        .map((match) => ({ column: Number(match[1]), row: Number(match[2]), alt: match[3] }));
      assert.deepEqual(placed, [{ column: 1, row: 1, alt: '上限の内側の画像' }]);
      const media = [...parts.keys()].filter((name) => name.startsWith('xl/media/'));
      assert.equal(media.length, 1);
      assert.ok(parts.get(media[0]).equals(await readFile(sampleImage)), 'the image is embedded byte-for-byte');
      expectCell(cells, 'B7', '[読めない画像]');

      // 長い文字列は1つのセルの上限で切り詰める。
      assert.equal(Array.from(cells.get('B8').text).length, 32767);

      // Excelの範囲: XFD（16384列目）より右の番地を、どこにも書かない。広い表はXFDで止まる。
      /** 列名を1始まりの列番号にする。 */
      const columnNumber = (name) => [...name].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
      const refs = [...sheet.matchAll(/(?:r|ref)="([A-Z]+)\d+(?::([A-Z]+)\d+)?"/g)].flatMap((match) => [match[1], match[2]].filter(Boolean));
      assert.equal(Math.max(...refs.map(columnNumber)), 16384, 'content reaches XFD but not beyond');
      // コードは言語名の行（B9）の次の行。長い行は1つのセルの上限で切り詰める。背景は行の長さによらず本文幅（AB列）までで、
      // 長い行のために書式だけのセルを増やさない。失敗時に巨大な文字列を出力しないよう、一致だけを確かめる。
      expectCell(cells, 'B9', 'text');
      assert.ok(cells.get('B10')?.text === 'a'.repeat(32767), 'the code line is truncated to the cell limit');
      assert.ok(cells.has('AB10') && !cells.has('AC10'), 'the code background stops at the page width');
      // 表はコードの次の行から始まる（コードの後には空行を入れない）。
      expectCell(cells, 'XFD11', 'x');
      const area = /'([^']+)'!\$A\$1:\$([A-Z]+)\$\d+</.exec(parts.get('xl/workbook.xml').toString('utf8'));
      assert.equal(area?.[2], 'XFD', 'the print area stays inside the sheet');
    });
  });

  /**
   * XLSX と併用できない指定を、描画を始める前に拒否する（終了コード2）。
   * --merge は PDF・DOCX・EPUB だけ、--html-* は HTML だけの指定。
   */
  test('options that do not apply to XLSX are rejected', async () => {
    await withDirectory(async (directory) => {
      await copySample(directory);
      const merge = await runWithoutBrowser(['docs/xlsx-sample.md', 'docs/xlsx-sample.md', '--merge', '--format', 'xlsx', '-o', 'out.xlsx'], { cwd: directory });
      assert.equal(merge.code, 2);
      assert.match(merge.stderr, /Invalid --merge: it supports --format pdf, docx, and epub only\./);
      const html = await runWithoutBrowser(['docs/xlsx-sample.md', '-o', 'out.xlsx', '--html-outline'], { cwd: directory });
      assert.equal(html.code, 2);
      // --xlsx-drawio-shapes は XLSX だけの指定。ほかの形式と併用すると描画前に拒否する。
      for (const format of ['pdf', 'docx', 'html', 'epub']) {
        const drawio = await runWithoutBrowser(['docs/xlsx-sample.md', '--format', format, '--xlsx-drawio-shapes'], { cwd: directory });
        assert.equal(drawio.code, 2, format);
        assert.match(drawio.stderr, /Invalid --xlsx-drawio-shapes: it supports --format xlsx only\./);
      }
    });
  });

  /**
   * --xlsx-drawio-shapes で、draw.ioの図を埋め込んだSVG画像を編集できるExcelの図形にする。図全体はグループにせず、
   *   図形・コネクタ・stencilのまとまりをそれぞれ最上位の配置にし、コネクタの接続先も最上位の図形にする（グループ化の解除をしなくても接続が有効）。
   * shapes: 角丸四角形（調整値）・ひし形・楕円の標準図形、文字だけのセル（塗り・線なし）、色・文字色、HTMLのラベルの改行と要素の除去、
   *   コンテナの子の位置（親の位置からの相対）、非表示のセルを描かないこと、stencil を色ごとのフリーフォームのグループにすること、
   *   対応のない図形を四角形にして警告すること。
   * edges: 図形の接続点どうしの直線はコネクタで、接続先の図形のID・接続点の番号を参照すること。直交の辺は接続付きの折れ線コネクタ、
   *   破線・矢印（Excelにない矢印は省いて警告）、辺のラベルの文字枠、折りたたまれた子への辺を表示される祖先へつなぐこと。
   * range: スキーマの範囲を超える余白・回転・線の太さ、プロトタイプの名前のdirectionでも、図を画像へ戻さず範囲内の値で書くこと。
   * pages: 圧縮されたページを展開し、複数ページではSVGの寸法に合うページを選ぶこと。
   * fallback: draw.ioの図でないSVGは画像のまま（警告なし）、壊れた図は画像にして警告すること。図形にした図の画像のパーツは作らない。
   * compat: 指定しなければ、すべて従来どおり画像で、図形にした図の要素はその画像の枠の中に収まること。
   */
  test('--xlsx-drawio-shapes writes draw.io diagrams as editable Excel shapes', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      const stencil = compressDrawio('<shape w="60" h="40" aspect="variable"><foreground><rect x="0" y="0" w="60" h="40"/><fillstroke/>'
        + '<fillcolor color="#0000ff"/><ellipse x="10" y="10" w="20" h="20"/><fill/>'
        + '<path><move x="0" y="40"/><arc rx="30" ry="20" x-axis-rotation="0" large-arc-flag="0" sweep-flag="1" x="60" y="40"/></path><stroke/>'
        + '</foreground></shape>');
      const main = graphModel([
        mxCell({ id: 'start', value: '開始', style: 'rounded=1;whiteSpace=wrap;html=1;fillColor=#e8f5e9;strokeColor=#2e7d32;fontColor=#1b5e20;', vertex: '1', parent: '1' }, box(0, 0, 100, 40)),
        mxCell({ id: 'check', value: '<b>判定</b><br>する?', style: 'rhombus;whiteSpace=wrap;html=1;', vertex: '1', parent: '1' }, box(200, -20, 120, 80)),
        mxCell({ id: 'yes', value: 'はい', style: 'edgeStyle=none;html=1;exitX=1;exitY=0.5;entryX=0;entryY=0.5;', edge: '1', parent: '1', source: 'start', target: 'check' }, EDGE_GEOMETRY),
        mxCell({ id: 'end', value: '終了', style: 'ellipse;whiteSpace=wrap;html=1;', vertex: '1', parent: '1' }, box(400, 60, 120, 60)),
        mxCell({ id: 'route', value: '', style: 'edgeStyle=orthogonalEdgeStyle;html=1;dashed=1;startArrow=oval;endArrow=ERmany;', edge: '1', parent: '1', source: 'check', target: 'end' }, EDGE_GEOMETRY),
        mxCell({ id: 'note', value: '注記', style: 'text;html=1;', vertex: '1', parent: '1' }, box(0, 100, 80, 20)),
        mxCell({ id: 'stencil', value: '', style: `shape=stencil(${stencil});fillColor=#ff0000;`, vertex: '1', parent: '1' }, box(0, 140, 60, 40)),
        mxCell({ id: 'aws', value: 'AWS', style: 'shape=mxgraph.aws4.lambda;', vertex: '1', parent: '1' }, box(100, 140, 40, 40)),
        mxCell({ id: 'container', value: '', style: 'group', vertex: '1', parent: '1' }, box(300, 200, 100, 60)),
        mxCell({ id: 'child', value: '子', style: 'whiteSpace=wrap;', vertex: '1', parent: 'container' }, box(10, 20, 50, 30)),
        mxCell({ id: 'hidden', value: '隠し', style: '', vertex: '1', parent: '1', visible: '0' }, box(0, 200, 40, 20)),
        // UserObject（Mermaidから作った図など）はIDとラベルを外側の要素に持つ。
        `<UserObject label="包み" id="wrapped">${mxCell({ style: '', vertex: '1', parent: '1' }, box(150, 200, 60, 30))}</UserObject>`,
        // 辺のラベルの垂直のずれ（y=20）は、右向きの線ではdraw.ioと同じく線の上側（yが小さい側）へずらす。
        mxCell({ id: 'free', value: '上のラベル', style: 'edgeStyle=none;html=1;endArrow=toString;', edge: '1', parent: '1' },
          '<mxGeometry y="20" relative="1" as="geometry"><mxPoint x="0" y="300" as="sourcePoint"/><mxPoint x="100" y="300" as="targetPoint"/></mxGeometry>'),
        // 既定の向き（east）の台形は、Excelの台形と同じ向き（回転なし）。
        mxCell({ id: 'trap', value: '台形', style: 'shape=trapezoid;whiteSpace=wrap;', vertex: '1', parent: '1' }, box(200, 300, 80, 40)),
        // Objectのプロトタイプの名前は図形名として扱わない。
        mxCell({ id: 'proto', value: 'プロト', style: 'shape=constructor;', vertex: '1', parent: '1' }, box(300, 300, 40, 40)),
        // 折りたたまれたコンテナ自身は描き、子は描かない。
        mxCell({ id: 'fold', value: '畳んだ枠', style: '', vertex: '1', parent: '1', collapsed: '1' }, box(400, 300, 100, 40)),
        mxCell({ id: 'folded', value: '畳まれた子', style: '', vertex: '1', parent: 'fold' }, box(10, 10, 50, 20)),
        // 折りたたまれたコンテナの子への辺は、draw.ioと同じく表示される祖先（畳んだ枠）につなぐ。
        mxCell({ id: 'toFolded', value: '', style: 'edgeStyle=none;html=1;exitX=1;exitY=0.5;', edge: '1', parent: '1', source: 'trap', target: 'folded' }, EDGE_GEOMETRY)
      ]);
      // スキーマの範囲を超える値: 巨大な余白はint32へ、巨大な回転は0〜360度へ丸め、太すぎる線は上限へ丸める（画像へ戻さない）。
      // directionがプロトタイプの名前なら既定の向き（east）として扱う。太い線（幅500px）は外接枠を線幅の半分だけ広げる。
      const range = graphModel([
        // 回転した図形の文字は別の文字枠に分けないため、巨大な余白がそのまま余白（int32へ丸める）になる。
        mxCell({ id: 'pad', value: '余白', style: 'spacing=400000;rotation=10;', vertex: '1', parent: '1' }, box(100, 100, 40, 20)),
        mxCell({ id: 'spin', value: '', style: `shape=stencil(${stencil});rotation=100000000;`, vertex: '1', parent: '1' }, box(160, 100, 30, 20)),
        mxCell({ id: 'dir', value: '向き', style: 'triangle;direction=constructor;', vertex: '1', parent: '1' }, box(220, 100, 40, 30)),
        mxCell({ id: 'thick', value: '太線', style: 'strokeWidth=500;', vertex: '1', parent: '1' }, box(300, 300, 40, 20)),
        // 負・極端なarcSizeでも角丸の調整値は0〜50000の整数（指数表記にしない）。
        mxCell({ id: 'arcNeg', value: '負の角', style: 'rounded=1;arcSize=-1e300;', vertex: '1', parent: '1' }, box(280, 100, 40, 20)),
        // 非表示のグループ（G）の中の端点（T）への辺は、draw.ioと同じく描かない（外側のコンテナVへ付け替えない）。
        mxCell({ id: 'V', value: '外枠', style: 'group', vertex: '1', parent: '1' }, box(100, 180, 120, 60)),
        mxCell({ id: 'G', value: '', style: 'group', vertex: '1', parent: 'V', visible: '0' }, box(10, 10, 100, 40)),
        mxCell({ id: 'T', value: '隠れた端点', style: '', vertex: '1', parent: 'G' }, box(5, 5, 40, 20)),
        // 端点の座標（sourcePoint・targetPoint）が保存されていても、draw.ioと同じく線を描かない。
        mxCell({ id: 'toHidden', value: '', style: 'edgeStyle=none;html=1;', edge: '1', parent: '1', source: 'pad', target: 'T' },
          '<mxGeometry relative="1" as="geometry"><mxPoint x="140" y="110" as="sourcePoint"/><mxPoint x="300" y="300" as="targetPoint"/></mxGeometry>')
      ]);
      // stencilの宣言の幅・高さが極小だと、図形の枠へ伸縮した経路の座標がスキーマの範囲を超えるため、図を画像のまま残す。
      const tinyStencil = compressDrawio('<shape w="0.000000000001" h="0.000000000001" aspect="variable"><foreground>'
        + '<path><move x="0" y="0"/><line x="100" y="100"/></path><stroke/></foreground></shape>');
      const tiny = graphModel([mxCell({ id: 'tiny', value: '', style: `shape=stencil(${tinyStencil});`, vertex: '1', parent: '1' }, box(0, 0, 40, 20))]);
      // 枠の幅・高さが0のセルのstencilも、書き出し時の経路の幅（1EMU）で伸縮した座標が範囲を超えるため、画像のまま残す。
      const zeroStencil = compressDrawio('<shape w="1e-30" h="1e-30" aspect="variable"><foreground>'
        + '<path><move x="0" y="0"/><line x="1" y="1"/></path><stroke/></foreground></shape>');
      const zero = graphModel([
        mxCell({ id: 'base', value: '基準', style: '', vertex: '1', parent: '1' }, box(0, 0, 40, 20)),
        mxCell({ id: 'zero', value: '', style: `shape=stencil(${zeroStencil});`, vertex: '1', parent: '1' }, box(20, 10, 0, 0))
      ]);
      // SVGのviewBoxが巨大だと、画像の枠へ収める縮尺で図形が1EMU未満に縮むため、画像のまま残す。
      const hugeView = drawioSvg([graphModel([mxCell({ id: 'v', value: '巨大な枠', style: '', vertex: '1', parent: '1' }, box(0, 0, 40, 20))])],
        { width: 10000000000, height: 10000000000 }).replace(/ width="10000000000" height="10000000000"/, ' width="40" height="20"');
      const pageOne = graphModel([mxCell({ id: 'p1', value: '一ページ目', style: '', vertex: '1', parent: '1' }, box(0, 0, 200, 100))]);
      const pageTwo = graphModel([mxCell({ id: 'p2', value: '二ページ目', style: '', vertex: '1', parent: '1' }, box(0, 0, 80, 40))]);
      await writeFiles(directory, {
        'docs/images/main.drawio.svg': drawioSvg([main], { x: -1, y: -21, width: 522, height: 362 }),
        'docs/images/pages.drawio.svg': drawioSvg([compressDrawio(pageOne), compressDrawio(pageTwo)], { x: -0.5, y: -0.5, width: 81, height: 41 }),
        'docs/images/plain.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" viewBox="0 0 40 20"><rect width="40" height="20" fill="#336699"/></svg>',
        'docs/images/broken.drawio.svg': drawioSvg(['!!! not a compressed page !!!'], { width: 40, height: 20 }),
        // 負の幅はExcelが開けない値のため、図形にせず画像にする。
        'docs/images/negative.drawio.svg': drawioSvg([graphModel([mxCell({ id: 'n', value: '負', style: '', vertex: '1', parent: '1' }, box(0, 0, -50, 20))])],
          { width: 50, height: 20 }),
        'docs/images/range.drawio.svg': drawioSvg([range], { x: 50, y: 50, width: 540, height: 520 }),
        'docs/images/tiny.drawio.svg': drawioSvg([tiny], { width: 40, height: 20 }),
        'docs/images/zero.drawio.svg': drawioSvg([zero], { width: 40, height: 20 }),
        'docs/images/huge-view.drawio.svg': hugeView,
        'docs/drawio.md': [
          '# 図', '',
          '![メインの図](images/main.drawio.svg)', '',
          '![複数ページ](images/pages.drawio.svg)', '',
          '![普通のSVG](images/plain.svg)', '',
          '![壊れた図](images/broken.drawio.svg)', '',
          '![負の幅](images/negative.drawio.svg)', '',
          '![範囲外の値](images/range.drawio.svg)', '',
          '![極小のstencil](images/tiny.drawio.svg)', '',
          '![大きさ0のstencil](images/zero.drawio.svg)', '',
          '![巨大なviewBox](images/huge-view.drawio.svg)', ''
        ].join('\n')
      });
      const [shapes, pictures] = await Promise.all([
        run(['docs/drawio.md', '-o', 'shapes.xlsx', '--xlsx-drawio-shapes', '--json'], { cwd: directory }),
        run(['docs/drawio.md', '-o', 'pictures.xlsx', '--json'], { cwd: directory })
      ]);
      assert.equal(shapes.code, 0, shapes.stderr);
      assert.equal(pictures.code, 0, pictures.stderr);
      assert.deepEqual(JSON.parse(pictures.stdout).results[0].warnings, []);
      const warnings = JSON.parse(shapes.stdout).results[0].warnings;
      assert.deepEqual(warnings.filter((warning) => !warning.startsWith('A draw.io diagram could not be converted')), [
        'A draw.io diagram has shapes with no Excel equivalent; they were drawn as rectangles: constructor, mxgraph.aws4.lambda: メインの図',
        'A draw.io diagram has arrowheads with no Excel equivalent; they were omitted: ERmany, toString: メインの図'
      ]);
      assert.equal(warnings.filter((warning) => /^A draw\.io diagram could not be converted to Excel shapes and was placed as a picture \(.+\): 壊れた図$/.test(warning)).length, 1,
        JSON.stringify(warnings));
      assert.ok(warnings.includes('A draw.io diagram could not be converted to Excel shapes and was placed as a picture '
        + '(the diagram has coordinates, sizes, or line widths outside the range Excel accepts): 負の幅'), JSON.stringify(warnings));
      assert.ok(warnings.includes('A draw.io diagram could not be converted to Excel shapes and was placed as a picture '
        + '(the diagram has coordinates, sizes, or line widths outside the range Excel accepts): 極小のstencil'), JSON.stringify(warnings));
      for (const alt of ['大きさ0のstencil', '巨大なviewBox']) {
        assert.ok(warnings.includes('A draw.io diagram could not be converted to Excel shapes and was placed as a picture '
          + `(the diagram has coordinates, sizes, or line widths outside the range Excel accepts): ${alt}`), JSON.stringify(warnings));
      }

      const parts = readZip(await readFile(path.join(directory, 'shapes.xlsx')));
      await assertWellFormed(parts);
      const drawing = parts.get('xl/drawings/drawing1.xml').toString('utf8');
      const anchors = readAnchors(drawing);
      const figures = readFigures(anchors);
      assert.deepEqual(figures.map((figure) => [figure.kind, figure.descr]),
        [['shapes', 'メインの図'], ['shapes', '複数ページ'], ['pic', '普通のSVG'], ['pic', '壊れた図'], ['pic', '負の幅'], ['shapes', '範囲外の値'], ['pic', '極小のstencil'],
          ['pic', '大きさ0のstencil'], ['pic', '巨大なviewBox']]);
      // 図全体をグループにせず、図の要素（図形・コネクタ・stencilのまとまり）をそれぞれ最上位の配置にする。代替テキストは図の最初の要素だけ。
      assert.deepEqual([...new Set(figures[0].anchors.map((anchor) => anchor.kind))].sort(), ['cxnSp', 'grpSp', 'sp']);
      for (const figure of figures.filter((item) => item.kind === 'shapes')) {
        assert.ok(figure.anchors.slice(1).every((anchor) => anchor.descr === ''), 'only the first element has the alt text');
      }
      // 図形にした図の画像は書かず、画像のまま置いた6枚だけがパーツになる（パーツの番号は文書内の画像の通し番号）。画像の名前は画像だけの連番。
      assert.deepEqual([...parts.keys()].filter((name) => name.startsWith('xl/media/')).sort(),
        ['xl/media/image3.png', 'xl/media/image4.png', 'xl/media/image5.png', 'xl/media/image7.png', 'xl/media/image8.png', 'xl/media/image9.png']);
      assert.deepEqual(anchors.filter((anchor) => anchor.kind === 'pic').map((anchor) => anchor.name), ['Picture 1', 'Picture 2', 'Picture 3', 'Picture 4', 'Picture 5', 'Picture 6']);
      assert.ok(!/prst="(?:Object|toString|constructor)"/.test(drawing), 'prototype names are not written as shape names');
      assert.ok(!/type="function/.test(drawing), 'prototype names are not written as arrowheads');
      const ids = [...drawing.matchAll(/<xdr:cNvPr id="(\d+)"/g)].map((match) => match[1]);
      assert.equal(new Set(ids).size, ids.length, 'shape ids are unique in the drawing');
      // 図の要素は列の幅に左右されない絶対位置（absoluteAnchor）で、配置の位置・大きさは要素のxfrmと同じ（負の位置は0）。
      for (const anchor of anchors.filter((item) => item.kind !== 'pic')) {
        assert.equal(anchor.anchor, 'absoluteAnchor', `anchor of ${anchor.name}`);
        assert.deepEqual([anchor.x, anchor.y], [Math.max(0, frameOf(anchor.xml).x), Math.max(0, frameOf(anchor.xml).y)], `position of ${anchor.name}`);
        assert.deepEqual([anchor.cx, anchor.cy], [frameOf(anchor.xml).cx, frameOf(anchor.xml).cy], `size of ${anchor.name}`);
      }

      // 指定なしの出力の画像の枠の中に、図の要素が収まる（横は画像の左端から右端まで。列の幅24pxでの見積もり）。
      // 縦は、図ごとの要素の範囲が前の図の範囲より下にある（図どうしが重ならない）ことを確かめる。
      const before = readAnchors(readZip(await readFile(path.join(directory, 'pictures.xlsx'))).get('xl/drawings/drawing1.xml').toString('utf8'));
      assert.deepEqual(before.map((anchor) => anchor.kind), ['pic', 'pic', 'pic', 'pic', 'pic', 'pic', 'pic', 'pic', 'pic']);
      let previousBottom = -Infinity;
      for (const [index, figure] of figures.entries()) {
        const picture = before[index];
        if (figure.kind === 'pic') {
          assert.deepEqual([figure.anchors[0].column, figure.anchors[0].row, figure.anchors[0].cx, figure.anchors[0].cy],
            [picture.column, picture.row, picture.cx, picture.cy], `picture ${index}`);
          continue;
        }
        const left = picture.column * 24 * 9525 + picture.columnOffset;
        const frames = figure.anchors.map((anchor) => frameOf(anchor.xml));
        for (const [position, frame] of frames.entries()) {
          assert.ok(frame.x >= left - 9525 && frame.x + frame.cx <= left + picture.cx + 9525, `figure ${index} ${figure.anchors[position].name} x`);
        }
        const top = Math.min(...frames.map((frame) => frame.y));
        assert.ok(top >= previousBottom - 9525, `figure ${index} is below the previous figure`);
        previousBottom = Math.max(...frames.map((frame) => frame.y + frame.cy));
      }

      const group = figures[0].xml;
      // 角丸四角形: 色・文字色・調整値（短辺40pxの15%で半径6px → 15000）。
      const start = shapeWithText(group, '開始');
      assert.match(start, /<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 15000"\/><\/a:avLst>/);
      assert.match(start, /<a:solidFill><a:srgbClr val="E8F5E9"\/><\/a:solidFill><a:ln w="\d+"><a:solidFill><a:srgbClr val="2E7D32"\/>/);
      assert.match(start, /<a:srgbClr val="1B5E20"\/>/);
      // 位置は「開始」（モデル座標の原点にある100×40の図形）からの相対位置を、図の縮尺で割ってモデル座標に戻して確かめる。
      const origin = frameOf(start);
      const scale = origin.cx / (100 * 9525);
      assert.ok(Math.abs(origin.cy / (40 * 9525) - scale) < 1e-4, `the diagram keeps its aspect ratio (${scale})`);
      /** 要素の枠を、「開始」の左上を原点にしたモデル座標（px）で返す。 */
      const model = (xml) => {
        const frame = frameOf(xml);
        return { x: (frame.x - origin.x) / scale / 9525, y: (frame.y - origin.y) / scale / 9525, width: frame.cx / scale / 9525, height: frame.cy / scale / 9525 };
      };
      /** モデル座標の枠が期待の値（px）と0.01px未満で一致することを確かめる。 */
      const near = (xml, expected, label) => {
        const actual = model(xml);
        for (const [key, value] of Object.entries(expected)) assert.ok(Math.abs(actual[key] - value) < 0.01, `${label} ${key} ${actual[key]} vs ${value}`);
      };
      // ひし形: HTMLのラベルは<br>で段落を分け、<b>などの要素を除く。
      const check = shapeWithText(group, '判定');
      assert.match(check, /prst="diamond"/);
      assert.deepEqual([...check.matchAll(/<a:t>(.*?)<\/a:t>/g)].map((match) => match[1]), ['判定', 'する?']);
      assert.match(shapeWithText(group, '終了'), /prst="ellipse"/);
      // 文字だけのセルは塗り・線なしのテキストボックス。
      const note = shapeWithText(group, '注記');
      assert.match(note, /txBox="1"/);
      assert.match(note, /<a:prstGeom prst="rect"><a:avLst><\/a:avLst><\/a:prstGeom><a:noFill\/><a:ln><a:noFill\/><\/a:ln>/);
      // コンテナの子は親の位置（300, 200）からの相対位置。
      near(shapeWithText(group, '子'), { x: 310, y: 220, width: 50, height: 30 }, '子');
      // 対応のない図形は四角形。非表示のセルは描かない。
      assert.match(shapeWithText(group, 'AWS'), /prst="rect"/);
      assert.ok(!drawing.includes('隠し'), 'hidden cells are not drawn');
      assert.ok(!drawing.includes('畳まれた子'), 'children of a collapsed container are not drawn');
      assert.match(shapeWithText(group, '畳んだ枠'), /prst="rect"/);
      assert.match(shapeWithText(group, 'プロト'), /prst="rect"/);
      // 台形は回転せず、セルの枠のまま。
      const trapezoid = shapeWithText(group, '台形');
      assert.match(trapezoid, /<a:xfrm><a:off x="\d+" y="\d+"\/><a:ext cx="\d+" cy="\d+"\/><\/a:xfrm><a:prstGeom prst="trapezoid">/);
      near(trapezoid, { x: 200, y: 300, width: 80, height: 40 }, '台形');
      // 辺のラベルの中心は、線（y=300）の20px上（y=280）。
      const above = shapeWithText(group, '上のラベル');
      const label = model(above);
      assert.ok(Math.abs(label.y + label.height / 2 - 280) < 0.01, `label center y ${label.y + label.height / 2}`);
      near(shapeWithText(group, '包み'), { x: 150, y: 200 }, '包み');
      // stencil は色ごとのフリーフォーム（赤の塗りと線の四角形、青の塗りの楕円、黒の線の円弧）をグループにする。
      const stencilGroup = /<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="\d+" name="draw\.io 1 Group \d+"\/>.*?<\/xdr:grpSp>/s.exec(group)?.[0];
      assert.ok(stencilGroup, 'the stencil is a small group of its own');
      // まとまりの枠はシート上の位置・大きさ、子の座標空間（chOff・chExt）はモデル座標の枠（0, 140, 60×40）。
      near(stencilGroup, { x: 0, y: 140, width: 60, height: 40 }, 'stencil');
      assert.match(stencilGroup, new RegExp(`<a:chOff x="0" y="${140 * 9525}"/><a:chExt cx="${60 * 9525}" cy="${40 * 9525}"/>`));
      const stencilShapes = [...stencilGroup.matchAll(/<xdr:sp\b.*?<\/xdr:sp>/gs)].map((match) => match[0]);
      assert.equal(stencilShapes.length, 3);
      assert.match(stencilShapes[0], /<a:custGeom>.*<a:lnTo>.*<\/a:custGeom><a:solidFill><a:srgbClr val="FF0000"\/><\/a:solidFill><a:ln w="\d+">/s);
      assert.match(stencilShapes[1], /<a:custGeom>.*<a:cubicBezTo>.*<\/a:custGeom><a:solidFill><a:srgbClr val="0000FF"\/><\/a:solidFill><a:ln><a:noFill\/><\/a:ln>/s);
      // 円弧（半円）は3次ベジェ曲線2つにし、終点は輪郭の右下（図形の幅・高さ）になる。
      const arc = /<a:path w="(\d+)" h="(\d+)" fill="none">(.*?)<\/a:path>/s.exec(stencilShapes[2]);
      assert.ok(arc, 'the arc is an unfilled path');
      const curves = [...arc[3].matchAll(/<a:cubicBezTo>.*?<\/a:cubicBezTo>/gs)].map((match) => match[0]);
      assert.equal(curves.length, 2);
      assert.match(curves[1], new RegExp(`<a:pt x="${arc[1]}" y="${arc[2]}"/></a:cubicBezTo>$`));
      assert.match(stencilShapes[2], /<a:noFill\/><a:ln w="\d+"><a:solidFill><a:srgbClr val="000000"\/>/);
      // 接続点どうしの直線は、図形（開始の右・判定の左）に接続したコネクタ。辺のラベルは文字枠。
      /** 図形のIDを読む。 */
      const idOf = (shape) => /<xdr:cNvPr id="(\d+)"/.exec(shape)[1];
      const connector = /<xdr:cxnSp\b.*?<\/xdr:cxnSp>/s.exec(group)?.[0];
      assert.ok(connector, 'the straight edge is a connector');
      assert.match(connector, new RegExp(`<a:stCxn id="${idOf(start)}" idx="3"/><a:endCxn id="${idOf(check)}" idx="1"/>`));
      // コネクタは開始の右端の中央（100, 20）から判定の左端の中央（200, 20）まで。
      near(connector, { x: 100, y: 20, width: 100, height: 0 }, 'connector');
      // 接続先の図形も接続するコネクタも、どれかのグループの中ではなく最上位の配置にある（グループ化の解除をしなくても接続が有効）。
      for (const id of [idOf(start), idOf(check), idOf(connector)]) {
        const owner = figures[0].anchors.find((anchor) => anchor.xml.includes(`<xdr:cNvPr id="${id}" `));
        assert.ok(owner && owner.kind !== 'grpSp' && new RegExp(`^.{0,400}?<xdr:cNvPr id="${id}" `, 's').test(owner.xml), `element ${id} is top-level`);
      }
      assert.match(connector, /prst="straightConnector1".*<a:tailEnd type="triangle" w="med" len="med"\/>/s);
      assert.match(shapeWithText(group, 'はい'), /txBox="1"/);
      // 直交の辺（判定の右（320, 20）→ 横 → 縦 → 横 → 終了の左（400, 90））は、横に長い枠のZ字で始点がひし形に接続できるため、
      // 接続付きのZ字の折れ線コネクタ（中央の区間は50%、回転・反転なし）。楕円は接続点を付けない図形のため終点は接続しない。
      // 破線、始点は丸、Excelにない終点の矢印は省く。
      const route = connectorsOf(group).find((xml) => xml.includes('prst="bentConnector3"'));
      assert.ok(route, 'the orthogonal edge is a bent connector');
      near(route, { x: 320, y: 20, width: 80, height: 70 }, 'route');
      assert.match(route, new RegExp(`<a:stCxn id="${idOf(check)}" idx="3"/></xdr:cNvCxnSpPr>`));
      assert.match(route, /<a:xfrm><a:off/);
      assert.match(route, /<a:gd name="adj1" fmla="val 50000"\/>/);
      assert.match(route, /<a:prstDash val="dash"\/><a:headEnd type="oval" w="med" len="med"\/><\/a:ln>/);
      assert.ok(!/tailEnd/.test(route), 'the unsupported arrowhead is omitted');

      // 折りたたまれた子への辺は、台形の右端（280, 320）から畳んだ枠の左（接続点1）へのコネクタ。台形は接続点を付けない図形のため
      // 始点は接続しない。
      const fold = shapeWithText(group, '畳んだ枠');
      const connectors = [...group.matchAll(/<xdr:cxnSp\b.*?<\/xdr:cxnSp>/gs)].map((match) => match[0]);
      const toFold = connectors.find((xml) => xml.includes(`<a:endCxn id="${idOf(fold)}" idx="1"/>`));
      assert.ok(toFold, 'the edge to a collapsed child connects to the visible container');
      near(toFold, { x: 280, y: 320, width: 120, height: 0 }, 'toFold');
      assert.ok(!toFold.includes('<a:stCxn'), 'the trapezoid has no connection sites');
      // 余白はint32（ST_Coordinate32）、回転は0以上360度未満（ST_Angle）、線の太さはST_LineWidthの範囲で書く。
      const rangeGroup = figures[5].xml;
      assert.match(shapeWithText(rangeGroup, '余白'), /lIns="2147483647" tIns="2147483647" rIns="2147483647" bIns="2147483647"/);
      for (const [, name, value] of drawing.matchAll(/ (lIns|tIns|rIns|bIns|rot)="(-?\d+)"/g)) {
        assert.ok(Number(value) >= 0 && Number(value) <= (name === 'rot' ? 21599999 : 2147483647), `${name}=${value}`);
      }
      assert.ok([...drawing.matchAll(/ rot="(\d+)"/g)].some((match) => match[1] === String(280 * 60000)), 'a huge rotation is reduced modulo 360 degrees');
      for (const [, width] of drawing.matchAll(/<a:ln w="(\d+)"/g)) assert.ok(Number(width) <= 20116800, `line width ${width}`);
      assert.match(shapeWithText(rangeGroup, '太線'), /<a:ln w="\d+">/);
      // 既定の向き（east）の三角形は、上向きのExcelの三角形を90度回したもの。幅と高さが入れ替わるためラベルは別の文字枠になる。
      assert.match(rangeGroup, /<a:xfrm rot="5400000"><a:off x="-?\d+" y="-?\d+"\/><a:ext cx="\d+" cy="\d+"\/><\/a:xfrm><a:prstGeom prst="triangle">/);
      assert.match(shapeWithText(rangeGroup, '向き'), /txBox="1"/);
      assert.match(shapeWithText(rangeGroup, '負の角'), /<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 0"\/><\/a:avLst>/);
      for (const [, value] of drawing.matchAll(/fmla="val ([^"]*)"/g)) assert.match(value, /^-?\d+$/, `adjust value ${value}`);
      assert.ok(!drawing.includes('隠れた端点'), 'cells in a hidden group are not drawn');
      assert.ok(!rangeGroup.includes('<xdr:cxnSp'), 'an edge to a cell in a hidden group is not drawn');

      // 複数ページ: SVGの寸法（81×41）に合う2ページ目を選ぶ。
      assert.match(figures[1].xml, /<a:t>二ページ目<\/a:t>/);
      assert.ok(!figures[1].xml.includes('一ページ目'), 'the other page is not drawn');
    });
  });

  /**
   * 深い入れ子（8000段）の頂点へ多数（8000本）の辺がつながる図でも、辺の端点の判定がセルごとに1回で済み、
   * 処理時間がセル数に比例すること（入れ子の深さ×辺の数で伸びると、細工した図で変換が長く止まり、期限も効かない）。
   * 同じ文書をオプションなし（図を画像にする）で変換した時間を基準にし、比で判定する（マシンの速さに左右されないため）。
   * 比は環境で変わる。端点の判定を覚えていなかった版では約3.5〜5.5倍、覚える版では約1.1倍だった。
   */
  test('--xlsx-drawio-shapes keeps deep nesting with many edges proportional to the cell count', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      const depth = 8000;
      const cells = [mxCell({ id: 'a', value: 'A', style: '', vertex: '1', parent: '1' }, box(0, 0, 40, 20))];
      for (let index = 0; index < depth; index += 1) {
        cells.push(mxCell({ id: `n${index}`, value: '', style: '', vertex: '1', parent: index ? `n${index - 1}` : '1' }, box(0, 0, 40, 20)));
      }
      for (let index = 0; index < depth; index += 1) {
        cells.push(mxCell({ id: `e${index}`, style: 'edgeStyle=none;', edge: '1', parent: '1', source: 'a', target: `n${depth - 1}` }, EDGE_GEOMETRY));
      }
      await writeFiles(directory, {
        'deep.drawio.svg': drawioSvg([graphModel(cells)], { width: 40, height: 20 }),
        'deep.md': '![深い入れ子](deep.drawio.svg)\n'
      });
      /** 1回変換し、かかった時間（ミリ秒）を返す。 */
      const timed = async (args) => {
        const started = performance.now();
        const result = await run(args, { cwd: directory });
        assert.equal(result.code, 0, result.stderr);
        return { elapsed: performance.now() - started, warnings: JSON.parse(result.stdout).results[0].warnings };
      };
      const pictures = await timed(['deep.md', '-o', 'pictures.xlsx', '--json']);
      const shapes = await timed(['deep.md', '-o', 'shapes.xlsx', '--xlsx-drawio-shapes', '--json']);
      assert.deepEqual(shapes.warnings, [], 'the diagram becomes shapes, not a picture');
      assert.match(readZip(await readFile(path.join(directory, 'shapes.xlsx'))).get('xl/drawings/drawing1.xml').toString('utf8'), /name="draw\.io 1 Shape \d+"/);
      assert.ok(shapes.elapsed < pictures.elapsed * 2.5,
        `shapes ${Math.round(shapes.elapsed)} ms vs pictures ${Math.round(pictures.elapsed)} ms`);
    });
  });

  /**
   * 接続の範囲と、見た目を元の図に合わせる変換。
   * - 両端が図形につながり、横に長い枠で両端が横向きに出入りするS字の曲線は、反転を伴うExcelのコネクタにして両端を接続する。
   *   コネクタの始点・終点（反転の前の枠の左上・右下を写した点）が経路の始点・終点に一致する。
   * - 縦向きに出入りするZ字の折れ線と、L字の折れ線はコネクタにせず、接続のないフリーフォームにする。LibreOffice Calcは
   *   コネクタの形に従わず枠の縦横比から出入りの向きを決めて描き、回転も無視するため、これらはCalcで崩れる。
   *   中央の縦の区間が枠の中央からずれたZ字も、Calcがadj1を読まず中央に描くため、コネクタにしない。
   *   どのコネクタも回転（rot）を持たない。
   * - 線の端は、接続点（四角形の辺の中点）から1.5px以内のときだけ接続する。縦長の図形の右辺の上寄りから出る端、図形の輪郭の
   *   4px外から出る端（ガントの目盛りの線）は、Excelで図形を動かすと接続点へ引き直されて形が変わるため、接続しない。
   *   接続点から1pxずれた端は接続する。
   * - 点線の間隔（dashPattern、fixDash=1は線の太さによらない長さ）はcustDashの比、白抜きの矢印は塗りつぶしにして警告する。
   * - HTMLのラベルの一部の太字・文字色は、ランごとの書式になる。
   * - 余白が図形より大きい文字（凡例の色見本）は、draw.ioと同じく文字の領域の中心に置いた別の文字枠になる。
   * - 辺の子の大きさのある頂点（番号の印）は、辺の経路に沿った位置に図形として描く。
   * 回帰リスク: 接続の割合の低下、反転の取り違えによる線の位置ずれ、Calcで崩れるコネクタ（縦長・L字・回転・中央からずれたZ字）を
   * 書くこと、接続点から離れた端の接続（動かすと線が接続点へ集まる）、接続点の取り違え、
   * 点線・白抜き・太字・色の消失、凡例の重なり、番号の印の欠落。
   */
  test('--xlsx-drawio-shapes connects simple routes and keeps dashes, label formats, detached labels, and edge ornaments', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      /** 経由点を持つ辺のmxGeometry。 */
      const via = (...points) => `<mxGeometry relative="1" as="geometry"><Array as="points">${points.map(([x, y]) => `<mxPoint x="${x}" y="${y}"/>`).join('')}</Array></mxGeometry>`;
      const cells = [
        mxCell({ id: 'a', value: '上', style: '', vertex: '1', parent: '1' }, box(0, 0, 80, 40)),
        mxCell({ id: 'b', value: '下', style: '', vertex: '1', parent: '1' }, box(320, 200, 80, 40)),
        // 上の下端の中央（40, 40）から縦 → 横 → 縦で下の上端の中央（360, 200）へ（縦向きに出入りする）。点線（線3px・間隔4px、fixDash）。
        mxCell({ id: 'bent', style: 'edgeStyle=none;html=1;exitX=0.5;exitY=1;entryX=0.5;entryY=0;dashed=1;fixDash=1;dashPattern=3 4;strokeWidth=2;', edge: '1', parent: '1', source: 'a', target: 'b' },
          via([40, 120], [360, 120])),
        // 上の右端の中央（80, 20）から横 → 縦で下の上端の中央（360, 200）へのL字の折れ線。
        mxCell({ id: 'ell', style: 'edgeStyle=none;html=1;exitX=1;exitY=0.5;entryX=0.5;entryY=0;', edge: '1', parent: '1', source: 'a', target: 'b' },
          via([360, 20])),
        // 下の左端の中央（320, 220）から左上へ、上の右端の中央（80, 20）への横に長い枠のS字の曲線。白抜きの三角の矢印。
        mxCell({ id: 'curve', style: 'edgeStyle=none;curved=1;html=1;exitX=0;exitY=0.5;entryX=1;entryY=0.5;endArrow=block;endFill=0;', edge: '1', parent: '1', source: 'b', target: 'a' },
          via([200, 220], [200, 20])),
        // 辺の子の番号の印（16×16の黒丸、辺の始点（x=-1）から offset (-8, 4) の位置）と、その中の文字。
        mxCell({ id: 'mark', value: '', style: 'ellipse;fillColor=#000000;strokeColor=none;', vertex: '1', connectable: '0', parent: 'bent' },
          '<mxGeometry x="-1" relative="1" width="16" height="16" as="geometry"><mxPoint x="-8" y="4" as="offset"/></mxGeometry>'),
        mxCell({ id: 'markText', value: '1', style: 'text;html=1;fontColor=#ffffff;spacing=0;', vertex: '1', connectable: '0', parent: 'mark' }, box(0, 0, 16, 16)),
        // 縦長（40×200）の図形の右辺の上寄り（exitY=0.05、(540, 10)）から、右の図形の左端の中央（640, 10）への直線。
        // 始点は接続点（右辺の中点 (540, 100)）から90px離れているため接続せず、終点だけを接続点1につなぐ。
        mxCell({ id: 'tall', value: '縦長', style: '', vertex: '1', parent: '1' }, box(500, 0, 40, 200)),
        mxCell({ id: 'peer', value: '相手', style: '', vertex: '1', parent: '1' }, box(640, -10, 80, 40)),
        mxCell({ id: 'tallEdge', style: 'edgeStyle=none;html=1;exitX=1;exitY=0.05;entryX=0;entryY=0.5;', edge: '1', parent: '1', source: 'tall', target: 'peer' }, EDGE_GEOMETRY),
        // 帯（660, 120, 100×40）の上辺の4px外・左寄り（exitX=0.25、exitY=-0.1、(685, 116)）から相手の下端の中央（680, 30）への
        // 目盛りの線。始点は接続点（上辺の中点 (710, 120)）から約25px離れているため接続しない。
        mxCell({ id: 'bar', value: '帯', style: '', vertex: '1', parent: '1' }, box(660, 120, 100, 40)),
        mxCell({ id: 'tick', style: 'edgeStyle=none;html=1;exitX=0.25;exitY=-0.1;entryX=0.5;entryY=1;endArrow=none;', edge: '1', parent: '1', source: 'bar', target: 'peer' }, EDGE_GEOMETRY),
        // 帯の上辺の中点から1px右（exitX=0.51、(711, 120)）から相手の右端の中央（720, 10）への直線。丸めの誤差の範囲として接続する。
        mxCell({ id: 'nearSite', style: 'edgeStyle=none;html=1;exitX=0.51;exitY=0;entryX=1;entryY=0.5;', edge: '1', parent: '1', source: 'bar', target: 'peer' }, EDGE_GEOMETRY),
        // 中央の縦の区間が始点寄り（(600 - 580) / 120 ≒ 17%）の横に長いZ字。Calcはadj1を読まず中央に描くため、コネクタにしない。
        mxCell({ id: 'p1', value: 'P1', style: '', vertex: '1', parent: '1' }, box(500, 260, 80, 40)),
        mxCell({ id: 'p2', value: 'P2', style: '', vertex: '1', parent: '1' }, box(700, 320, 80, 40)),
        mxCell({ id: 'offCenter', style: 'edgeStyle=none;html=1;exitX=1;exitY=0.5;entryX=0;entryY=0.5;', edge: '1', parent: '1', source: 'p1', target: 'p2' },
          via([600, 280], [600, 340])),
        // 一部だけ太字・色付きのラベル。
        mxCell({ id: 'runs', value: '<b>名前</b> <font color="#6e6e6e">120</font>', style: 'text;html=1;', vertex: '1', parent: '1' }, box(0, 300, 120, 20)),
        // 凡例: 12×12の色見本に、左の余白60pxで右へずらした文字（文字の領域の幅は負）。
        mxCell({ id: 'legend', value: '凡例', style: 'html=1;fillColor=#f58518;strokeColor=none;spacing=0;spacingLeft=60;align=center;', vertex: '1', parent: '1' }, box(0, 340, 12, 12))
      ];
      await writeFiles(directory, {
        'routes.drawio.svg': drawioSvg([graphModel(cells)], { x: -1, y: -11, width: 790, height: 380 }),
        'routes.md': '![経路](routes.drawio.svg)\n'
      });
      const result = await run(['routes.md', '-o', 'routes.xlsx', '--xlsx-drawio-shapes', '--json'], { cwd: directory });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).results[0].warnings, ['A draw.io diagram has hollow arrowheads that Excel draws filled: block: 経路']);
      const parts = readZip(await readFile(path.join(directory, 'routes.xlsx')));
      await assertWellFormed(parts);
      const xml = readFigures(readAnchors(parts.get('xl/drawings/drawing1.xml').toString('utf8')))[0].xml;
      const top = shapeWithText(xml, '上');
      const bottom = shapeWithText(xml, '下');
      const origin = frameOf(top);
      const scale = origin.cx / (80 * 9525);
      /** モデル座標の点を、シート上の位置（EMU）にする。 */
      const sheet = ([x, y]) => [origin.x + x * scale * 9525, origin.y + y * scale * 9525];
      /** コネクタの始点・終点（反転の前の枠の左上・右下を、反転した点、EMU）。コネクタは回転しない（別に確かめる）。 */
      const ends = (connector) => {
        const frame = frameOf(connector);
        const flipH = /<a:xfrm\b[^>]*flipH="1"/.test(connector);
        const flipV = /<a:xfrm\b[^>]*flipV="1"/.test(connector);
        return [[0, 0], [frame.cx, frame.cy]].map(([x, y]) => [frame.x + (flipH ? frame.cx - x : x), frame.y + (flipV ? frame.cy - y : y)]);
      };
      /** 2点が2EMU（丸めの誤差）以内で一致することを確かめる。 */
      const same = (actual, expected, label) => assert.ok(Math.hypot(actual[0] - expected[0], actual[1] - expected[1]) <= 2, `${label} ${actual} vs ${expected}`);
      /** 図形のIDを読む。 */
      const idOf = (shape) => /<xdr:cNvPr id="(\d+)"/.exec(shape)[1];
      const curve = connectorsOf(xml).find((item) => item.includes('prst="curvedConnector3"'));
      assert.ok(curve, 'the curved route is a connector');
      // コネクタは、S字の曲線と3本の直線（縦長の図形から・目盛りの線・接続点の近くから）だけ。縦向きのZ字・L字・中央からずれた
      // Z字はコネクタにしない。
      assert.equal(connectorsOf(xml).length, 4, 'the vertical Z route, the L route, and the off-center Z route are not connectors');
      const peerId = idOf(shapeWithText(xml, '相手'));
      const barId = idOf(shapeWithText(xml, '帯'));
      /** 終点が相手の指定の接続点につながる直線のコネクタ。 */
      const straightTo = (site) => connectorsOf(xml).find((item) => item.includes('prst="straightConnector1"') && item.includes(`<a:endCxn id="${peerId}" idx="${site}"/>`));
      const tallEdge = straightTo(1);
      assert.ok(tallEdge && !tallEdge.includes('<a:stCxn'), 'the end far from the sites of a tall shape is not connected');
      assert.ok(!xml.includes(`<a:stCxn id="${idOf(shapeWithText(xml, '縦長'))}"`), 'nothing starts from a site of the tall shape');
      const tick = straightTo(2);
      assert.ok(tick && !tick.includes('<a:stCxn'), 'the end outside the outline of the bar is not connected');
      assert.match(straightTo(3) ?? '', new RegExp(`<a:stCxn id="${barId}" idx="0"/><a:endCxn id="${peerId}" idx="3"/>`),
        'the end 1px from the top site of the bar connects to it');
      assert.equal(xml.split(`<a:stCxn id="${barId}"`).length - 1, 1, 'only the end near a site connects to the bar');
      for (const name of ['P1', 'P2']) {
        assert.ok(!xml.includes(`Cxn id="${idOf(shapeWithText(xml, name))}"`), `nothing connects to ${name}`);
      }
      assert.ok(connectorsOf(xml).every((item) => !/<a:xfrm\b[^>]*\brot=/.test(item)), 'no connector is rotated');
      // 縦に出るZ字: 接続のないフリーフォーム（custGeom）。点線は線3px・間隔4pxを線の太さ2pxで割った比（150%・200%）。
      const bent = [...xml.matchAll(/<xdr:sp\b.*?<\/xdr:sp>/gs)].map((match) => match[0])
        .find((item) => item.includes('<a:custGeom>') && item.includes('<a:custDash>'));
      assert.ok(bent && !bent.includes('Cxn id='), 'the vertical route is a freeform without connections');
      assert.match(bent, /<a:custDash><a:ds d="150000" sp="200000"\/><\/a:custDash>/);
      // 左上へ向かうS字の曲線: 下の左（接続点1）から上の右（接続点3）へ。白抜きの指定でも塗りつぶしの三角。
      assert.match(curve, new RegExp(`<a:stCxn id="${idOf(bottom)}" idx="1"/><a:endCxn id="${idOf(top)}" idx="3"/>`));
      const [curveStart, curveEnd] = ends(curve);
      same(curveStart, sheet([320, 220]), 'curve start');
      same(curveEnd, sheet([80, 20]), 'curve end');
      assert.match(curve, /<a:tailEnd type="triangle"/);
      // ランごとの書式: 「名前」は太字、「120」は灰色。
      const runs = shapeWithText(xml, '名前');
      assert.match(runs, /<a:r><a:rPr sz="\d+" b="1"><a:solidFill><a:srgbClr val="000000"\/>.*?<a:t>名前<\/a:t><\/a:r>/s);
      assert.match(runs, /<a:r><a:rPr sz="\d+"><a:solidFill><a:srgbClr val="6E6E6E"\/>.*?<a:t>120<\/a:t><\/a:r>/s);
      // 凡例: 色見本は文字を持たず、文字は領域の中心（x = (60 + 12) / 2 = 36）を中心にした別の文字枠。
      const swatch = [...xml.matchAll(/<xdr:sp\b.*?<\/xdr:sp>/gs)].map((match) => match[0]).find((item) => item.includes('F58518'));
      assert.ok(swatch && !swatch.includes('<a:t>'), 'the swatch has no text');
      const legend = frameOf(shapeWithText(xml, '凡例'));
      assert.ok(Math.abs((legend.x + legend.cx / 2 - origin.x) / scale / 9525 - 36) < 0.01, 'the legend text is centered on the text area');
      // 番号の印: 辺の始点（40, 40）+ offset (-8, 4) を左上にした16×16の黒丸と、その中の文字「1」。
      const mark = [...xml.matchAll(/<xdr:sp\b.*?<\/xdr:sp>/gs)].map((match) => match[0]).find((item) => item.includes('prst="ellipse"'));
      assert.ok(mark, 'the edge ornament is drawn');
      same([frameOf(mark).x, frameOf(mark).y], sheet([32, 44]), 'mark');
      same([frameOf(shapeWithText(xml, '1')).x, frameOf(shapeWithText(xml, '1')).y], sheet([32, 44]), 'mark text');
    });
  });

  /**
   * 原点から遠い小さな図と、子が親より先に並ぶ深い入れ子（20000段）の図が、画像へ戻らずに図形になること。
   * 回帰リスク: 図の座標をそのまま範囲の検査に使うと、遠い位置（x=150000）の図が画像に戻る。
   * 頂点の位置を再帰で求めると、深い入れ子で呼び出しのスタックが溢れて画像に戻る。
   */
  test('--xlsx-drawio-shapes keeps diagrams far from the origin and deeply nested children as shapes', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      const far = [
        mxCell({ id: 'p', value: 'P', style: '', vertex: '1', parent: '1' }, box(150000, 200000, 80, 40)),
        mxCell({ id: 'q', value: 'Q', style: '', vertex: '1', parent: '1' }, box(150200, 200000, 80, 40)),
        mxCell({ id: 'pq', style: 'edgeStyle=none;', edge: '1', parent: '1', source: 'p', target: 'q' }, EDGE_GEOMETRY)
      ];
      const depth = 20000;
      const nested = [];
      // 子を親より先に並べる（読み込みの順では親の位置がまだ求まっていない）。
      for (let index = depth - 1; index >= 0; index -= 1) {
        nested.push(mxCell({ id: `n${index}`, value: index === depth - 1 ? 'DEEP' : '', style: '', vertex: '1', parent: index ? `n${index - 1}` : '1' }, box(0, 0, 40, 20)));
      }
      await writeFiles(directory, {
        'far.drawio.svg': drawioSvg([graphModel(far)], { width: 281, height: 41 }),
        'nested.drawio.svg': drawioSvg([graphModel(nested)], { width: 41, height: 21 }),
        'far.md': '![遠い図](far.drawio.svg)\n\n![深い入れ子](nested.drawio.svg)\n'
      });
      const result = await run(['far.md', '-o', 'far.xlsx', '--xlsx-drawio-shapes', '--json'], { cwd: directory });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).results[0].warnings, [], 'both diagrams become shapes, not pictures');
      const drawing = readZip(await readFile(path.join(directory, 'far.xlsx'))).get('xl/drawings/drawing1.xml').toString('utf8');
      const figures = readFigures(readAnchors(drawing));
      assert.deepEqual(figures.map((figure) => [figure.kind, figure.descr]), [['shapes', '遠い図'], ['shapes', '深い入れ子']]);
      // 遠い図も画像の枠（シートの左端の列）に置かれ、PとQが200px離れて並び、コネクタはPの右とQの左に接続する。
      const p = shapeWithText(figures[0].xml, 'P');
      const q = shapeWithText(figures[0].xml, 'Q');
      assert.ok(frameOf(p).x < 100 * 9525, `P is placed near the left of the sheet (${frameOf(p).x})`);
      assert.equal(frameOf(q).x - frameOf(p).x, frameOf(p).cx / 80 * 200);
      /** 図形のIDを読む。 */
      const idOf = (shape) => /<xdr:cNvPr id="(\d+)"/.exec(shape)[1];
      assert.match(figures[0].xml, new RegExp(`<a:stCxn id="${idOf(p)}" idx="3"/><a:endCxn id="${idOf(q)}" idx="1"/>`));
      assert.match(figures[1].xml, /<a:t>DEEP<\/a:t>/);
    });
  });
});

/**
 * 画像の配置から、位置と寸法だけを取り出す。
 * @param {{column: number, row: number, width: number, height: number}} anchor - 画像の配置。
 * @returns {{column: number, row: number, width: number, height: number}} 位置と寸法。
 */
function pick(anchor) {
  return { column: anchor.column, row: anchor.row, width: anchor.width, height: anchor.height };
}
