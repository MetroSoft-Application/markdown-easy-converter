/**
 * @fileoverview `--format xlsx`（Excel方眼紙）の出力を、生成されたXLSXパッケージ（ZIP内のSpreadsheetML）から検証する。
 * 実行境界: Node（node:test）。CLI を子プロセスで実行し、描画にはテスト用ブラウザーを使う。
 * 入力は examples/xlsx-sample.md の1文書で、字下げ・表・画像・リンク・脚注などのパターンをすべてこの文書で確かめる。
 * 例外として、サンプルに入れると印刷が数百ページになるExcelの上限を超える入力だけを、画像を含む別の1文書にまとめる。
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
