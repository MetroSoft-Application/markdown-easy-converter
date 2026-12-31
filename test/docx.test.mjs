/**
 * @fileoverview `--format docx` の出力を、生成されたDOCXパッケージ（ZIP内のWordprocessingML）から検証する。
 * 実行境界: Node（node:test）。CLI を子プロセスで実行し、描画にはテスト用ブラウザーを使う。
 * 回帰リスク: Wordで開けない不正なXML・ZIP、見出し・リスト・表・数式・脚注・画像の欠落、
 * 出力先の上書き保護や`--html-*`との併用拒否など、HTML/PDFと共有する規則の破れ。
 * 時間を短くするため、同じ設定で済む確認は複数の文書の一括変換（--out-dir）1回にまとめる。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { browserPath, concurrency, needsBrowser, onePixelPng, readZip, run, runWithoutBrowser, withDirectory, writeFiles } from './helpers.mjs';

/**
 * XMLの各パーツが整形式であることを、ブラウザーのXMLパーサーで確かめる。Wordは不正なXMLを開けない。
 * @param {Map<string, Buffer>[]} packages - 検査する DOCX のパーツ（複数の DOCX をまとめて1回のブラウザー起動で調べる）。
 */
async function assertWellFormed(packages) {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  try {
    const page = await browser.newPage();
    const xmlParts = packages.flatMap((parts) => [...parts].filter(([name]) => /\.(?:xml|rels)$/.test(name)).map(([name, data]) => [name, data.toString('utf8')]));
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
 * 1ページのdraw.ioのSVG（ルートのcontent属性に図を持つ）を作る。
 * @param {string} cells - mxCell要素の並び。
 * @returns {string} SVG文書（400x200）。
 */
function drawioSvg(cells) {
  const file = `<mxfile><diagram id="p"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram></mxfile>`;
  const content = file.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200" content="${content}"><rect width="400" height="200" fill="#ccddee"/></svg>`;
}

/** 頂点のmxCellを作る。 */
const vertex = (id, value, style, x, y, width, height) => `<mxCell id="${id}" value="${value}" style="${style}" vertex="1" parent="1">`
  + `<mxGeometry x="${x}" y="${y}" width="${width}" height="${height}" as="geometry"/></mxCell>`;

describe('docx', { concurrency }, () => {
  /** --docx-drawio-shapes は DOCX だけの指定。ほかの形式と併用すると描画前に拒否する。 */
  test('--docx-drawio-shapes is rejected for other formats', async () => {
    await withDirectory(async (directory) => {
      await writeFiles(directory, { 'a.md': 'a' });
      for (const format of ['pdf', 'xlsx', 'html']) {
        const result = await runWithoutBrowser(['a.md', '--format', format, '--docx-drawio-shapes'], { cwd: directory });
        assert.equal(result.code, 2, format);
        assert.match(result.stderr, /Invalid --docx-drawio-shapes: it supports --format docx only\./);
      }
    });
  });

  /**
   * --docx-drawio-shapes で、draw.ioの図をWordの描画キャンバスの図形にする。
   * canvas: 画像と同じ大きさの行内のキャンバスで、画像を代替（Fallback）に残すこと。IDがパッケージ内で重複しないこと。
   * shapes: 色・文字・コネクタの接続先。文字の段落が本文の行間を引き継がないこと。
   * fit: Wordは枠からはみ出た文字を隠すため、収まらない文字を別の文字枠へ移すこと。背景付きのラベルは背景とまとめること。
   *   左へ90度回した文字は縦書き（vert270）にすること。
   * fallback: 普通のSVG・壊れた図・脚注の中の図は画像のまま（後の2つは警告）。
   * merge: --merge でも図形になること。compat: 指定しなければ図形も名前空間も出さないこと。
   */
  test('--docx-drawio-shapes writes draw.io diagrams as editable Word shapes', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      const cells = vertex('a', 'Box &amp; A', 'whiteSpace=wrap;fillColor=#ffcc00;', 0, 0, 120, 60)
        + vertex('b', 'B', 'whiteSpace=wrap;', 280, 0, 120, 60)
        + '<mxCell id="e" value="" style="endArrow=block;exitX=1;exitY=0.5;entryX=0;entryY=0.5;" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell>'
        + vertex('d', 'とても長いひし形の文字', 'rhombus;whiteSpace=wrap;', 0, 100, 140, 40)
        + vertex('l', 'ラベル文字', 'text;labelBackgroundColor=#ffffff;fillColor=#ffffff;', 180, 110, 56, 20)
        + vertex('v', '縦の題', 'text;rotation=-90;', 300, 120, 60, 20);
      await writeFiles(directory, {
        'flow.drawio.svg': drawioSvg(cells),
        'plain.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>',
        'broken.drawio.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" content="&lt;mxfile&gt;&lt;diagram&gt;!!!&lt;/diagram&gt;&lt;/mxfile&gt;"><rect width="20" height="20"/></svg>',
        'a.md': '![図 "1"](flow.drawio.svg)\n\n| 表 |\n| --- |\n| ![図2](flow.drawio.svg) |\n\n![普通](plain.svg)\n\n![壊れた図](broken.drawio.svg)\n\n注<sup class="footnote-ref"><a href="#fx">1</a></sup>\n\n<ol><li id="fx">脚注 <img src="flow.drawio.svg" alt="脚注の図"></li></ol>\n',
        'b.md': '# B\n'
      });
      const [shapes, pictures, merged] = await Promise.all([
        run(['a.md', '-o', 'shapes.docx', '--docx-drawio-shapes', '--json'], { cwd: directory }),
        run(['a.md', '-o', 'pictures.docx', '--json'], { cwd: directory }),
        run(['b.md', 'a.md', '--merge', '-o', 'merged.docx', '--docx-drawio-shapes', '--json'], { cwd: directory })
      ]);
      for (const result of [shapes, pictures, merged]) assert.equal(result.code, 0, result.stderr);
      const [parts, before, mergedParts] = await Promise.all(['shapes.docx', 'pictures.docx', 'merged.docx']
        .map(async (name) => readZip(await readFile(path.join(directory, name)))));
      await assertWellFormed([parts, before, mergedParts]);
      const { warnings } = JSON.parse(shapes.stdout).results[0];
      assert.equal(warnings.length, 2, warnings.join('\n'));
      assert.match(warnings[0], /could not be converted to Word shapes and was placed as a picture .*壊れた図/);
      assert.match(warnings[1], /in a footnote was placed as a picture.*脚注の図/);

      const document = parts.get('word/document.xml').toString('utf8');
      const choices = document.match(/<mc:Choice Requires="wpc">.*?<\/mc:Choice><mc:Fallback>.*?<\/mc:Fallback>/g);
      // 段落・表のセルの図と、生HTMLの脚注の一覧（本文にも残る）の図。
      assert.equal(choices.length, 3);
      const extents = choices[0].match(/<wp:extent [^>]*>/g);
      assert.equal(extents.length, 2);
      assert.equal(extents[0], extents[1]);
      assert.match(choices[0], /<wp:docPr id="\d+" name="draw\.io 1" descr="図 &quot;1&quot;"\/>/);
      assert.match(choices[0], /<mc:Fallback><w:drawing>.*<a:blip r:embed="rId\d+"\/>/);
      // 代替の画像は、キャンバスと同じ図のため同じIDを使う。それ以外のIDは重複しない。
      const ids = [...document.replace(/<mc:Fallback>.*?<\/mc:Fallback>/g, '').matchAll(/<(?:wp:docPr|wps:cNvPr|wpg:cNvPr) id="(\d+)"/g)].map((match) => match[1]);
      assert.equal(new Set(ids).size, ids.length);

      const elements = choices[0].match(/<wps:wsp>.*?<\/wps:wsp>/g);
      const withText = (text) => elements.find((xml) => xml.includes(`>${text}</w:t>`));
      const idOf = (xml) => /<wps:cNvPr id="(\d+)"/.exec(xml)[1];
      const boxA = withText('Box &amp; A');
      assert.match(boxA, /<a:srgbClr val="FFCC00"\/>/);
      assert.match(boxA, /<w:spacing w:before="0" w:after="0" w:line="\d+" w:lineRule="exact"\/>/);
      const connector = elements.find((xml) => xml.includes('<wps:cNvCnPr>'));
      assert.ok(connector.includes(`<a:stCxn id="${idOf(boxA)}" idx="3"/><a:endCxn id="${idOf(withText('B'))}" idx="1"/>`), connector);
      assert.match(connector, /<a:tailEnd type="triangle"/);

      const diamond = elements.find((xml) => xml.includes('prst="diamond"'));
      assert.doesNotMatch(diamond, /<wps:txbx>/);
      assert.match(withText('とても長いひし形の文字'), /<wps:cNvSpPr txBox="1"\/>/);
      const label = /<wpg:wgp>.*?<\/wpg:wgp>/.exec(choices[0])[0];
      assert.match(label, /<a:srgbClr val="FFFFFF"\/>.*ラベル文字/);
      assert.match(withText('縦の題'), /<a:xfrm><a:off.*vert="vert270"/);

      assert.doesNotMatch(parts.get('word/footnotes.xml').toString('utf8'), /wpc:/);
      assert.match(parts.get('word/footnotes.xml').toString('utf8'), /<pic:pic>/);
      assert.equal(mergedParts.get('word/document.xml').toString('utf8').match(/<wpc:wpc>/g).length, 3);
      assert.doesNotMatch(before.get('word/document.xml').toString('utf8'), /wpc|AlternateContent/);
      assert.deepEqual(JSON.parse(pictures.stdout).results[0].warnings, []);
    });
  });

  /**
   * --docx-drawio-shapes の境界条件。
   * align: 枠より長い文字を広げた文字枠へ移すとき、回転・縦書きでも揃えている辺が動かないこと。
   * extreme: 極端な文字サイズの図は、範囲外の値を書かずに画像へ戻して警告すること。行数の多い図で変換全体が失敗しないこと。
   *   縦書きは、Writerが1字ごとに行の高さぶん進むため、文字サイズの1.2倍 × 字数より長い枠にすること。
   * inline: 図は小さくても独立した段落に分け、行内（wp:inline）ではなく段落を基準に置くこと（行内だとWriterで1つずつ編集できない）。
   *   その段落の行の高さを図の高さにして場所を確保すること。見出しは文字全体が1つの見出しのまま残ること。
   *   リスト・引用・表のセルでは、番号が重複せず、字下げと縦線を引き継ぐこと。
   * breaks: 図の前後の改行（<br>）を図の段落に残さないこと（残すと、図の高さの行が増えて後の内容がページの外へ出る）。
   * tall: Wordの行の高さの上限を超える図は、後の内容と重ならないよう画像に戻して警告すること。
   */
  test('--docx-drawio-shapes keeps text anchored, survives extreme values, and gives diagrams their own paragraphs', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      const box = vertex('a', 'A', '', 0, 0, 40, 20);
      await writeFiles(directory, {
        // 90度回した図形の左揃え: 文字の先頭の辺は、図形の上の辺（y=20）にある。横向きのレーンの左揃え: 先頭は下の辺（y=120）。
        'align.drawio.svg': drawioSvg(vertex('r', 'LongLongLongText', 'rotation=90;align=left;fillColor=#ffffff;', 0, 40, 60, 20)
          + vertex('s', 'LongLongLongLongTitle', 'swimlane;horizontal=0;align=left;', 200, 80, 100, 40)
          + vertex('q', '縦書きの長い題', 'text;rotation=-90;', 300, 80, 60, 20)),
        'huge.drawio.svg': drawioSvg(vertex('h', 'A', 'whiteSpace=wrap;fontSize=1e300;', 0, 0, 100, 50)),
        'lines.drawio.svg': drawioSvg(vertex('m', 'x\n'.repeat(150_000).replaceAll('\n', '&#10;'), '', 0, 0, 100, 50)),
        'small.drawio.svg': drawioSvg(box).replace('width="400" height="200"', 'width="80" height="40"'),
        'wide.drawio.svg': drawioSvg(box).replace('width="400" height="200"', 'width="600" height="300"'),
        'align.md': '![揃え](align.drawio.svg)\n',
        'extreme.md': '![巨大](huge.drawio.svg)\n\n![多い行](lines.drawio.svg)\n',
        'middle.drawio.svg': drawioSvg(box).replace('width="400" height="200"', 'width="200" height="100"'),
        'inline.md': ['# 見出し ![広い](wide.drawio.svg) 後', '', '本文 ![小さい](small.drawio.svg) 続き', '',
          '## ![先頭](wide.drawio.svg) 図が先頭', '', '# 受注管理システムの全体構成と処理の流れ ![中](middle.drawio.svg)', '',
          '1. 項目 ![リスト](wide.drawio.svg) 項目の後', '', '> 引用 ![引用図](wide.drawio.svg) 引用の後', '',
          '| 表 |', '| --- |', '| セル ![セル図](small.drawio.svg) セルの後 |', ''].join('\n')
      });
      await writeFiles(directory, {
        'breaks.md': '<br>![前](small.drawio.svg)\n\n![後](small.drawio.svg)<br>\n\n| 表 |\n| --- |\n| <br>![表](small.drawio.svg)<br> |\n',
        'tall.drawio.svg': drawioSvg(box).replace('width="400" height="200"', 'width="1200" height="2400"'),
        'tall.md': '---\nmve-convert:\n  pdf:\n    format: A0\n---\n\n![高い](tall.drawio.svg)\n'
      });
      const result = await run(['align.md', 'extreme.md', 'inline.md', 'breaks.md', 'tall.md', '--format', 'docx', '--docx-drawio-shapes', '--json'], { cwd: directory });
      assert.equal(result.code, 0, result.stderr);
      const [align, extreme, inline, breaks, tall] = await Promise.all(['align', 'extreme', 'inline', 'breaks', 'tall']
        .map(async (name) => (await readZip(await readFile(path.join(directory, `${name}.docx`)))).get('word/document.xml').toString('utf8')));
      const { results } = JSON.parse(result.stdout);

      /** 文字を含む図形の枠（モデル座標のピクセル。図は等倍で置かれる）。 */
      const boxOf = (text) => {
        const xml = align.match(/<wps:wsp>.*?<\/wps:wsp>/g).find((item) => item.includes(`>${text}<`));
        const [, x, y, width, height] = /<a:off x="(-?\d+)" y="(-?\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(xml).map((value) => Number(value) / 9525);
        return { x, y, width, height };
      };
      assert.ok(boxOf('縦書きの長い題').height >= 7 * 11 * 1.2, 'vertical text has room for one line per character');
      const rotated = boxOf('LongLongLongText');
      const lane = boxOf('LongLongLongLongTitle');
      // 図の範囲は表示範囲の中央に置かれるため、位置は図形どうしの差で比べる。90度回した枠の先頭の辺は「中心のy - 幅/2」。
      const start = rotated.y + rotated.height / 2 - rotated.width / 2;
      assert.ok(rotated.width > 60 && lane.height > 40, 'the text boxes are enlarged');
      // 回転した図形の先頭の辺（y=20）と、レーンの下の辺（y=120）の差は100。
      assert.ok(Math.abs(lane.y + lane.height - start - 100) < 0.1, `${lane.y + lane.height} - ${start}`);

      assert.ok(results[1].warnings.length >= 1);
      assert.match(results[1].warnings[0], /could not be converted to Word shapes and was placed as a picture .*巨大/);
      assert.doesNotMatch(extreme, /="-?\d+(?:\.\d+)?e\+/);
      assert.match(extreme, /<pic:pic>/);

      assert.equal(breaks.match(/<wpc:wpc>/g).length, 3);
      assert.doesNotMatch(breaks.replace(/<mc:AlternateContent>.*?<\/mc:AlternateContent>/g, ''), /<w:br\/>/);
      assert.match(results[4].warnings[0], /placed as a picture \(it is taller than 55\.8 cm.*高い/);
      assert.doesNotMatch(tall, /<wpc:wpc>/);

      const paragraphs = inline.match(/<w:p>(?:(?!<w:p>).)*?<wpc:wpc>.*?<\/mc:AlternateContent><\/w:r>.*?<\/w:p>|<w:p>.*?<\/w:p>/g);
      const wide = paragraphs.find((xml) => xml.includes('descr="広い"'));
      assert.doesNotMatch(wide, /Heading1|>見出し|bookmarkStart/);
      /** 段落の文字だけをつなげる（図の中の文字と、表示に影響しない末尾の空白を除く）。 */
      const textOf = (xml) => [...xml.replace(/<mc:AlternateContent>.*?<\/mc:AlternateContent>/g, '').matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((match) => match[1]).join('').trimEnd();
      const headings = paragraphs.filter((xml) => /<w:pStyle w:val="Heading\d"\/>/.test(xml));
      assert.deepEqual(headings.map(textOf), ['見出し 後', '図が先頭', '受注管理システムの全体構成と処理の流れ']);
      for (const heading of headings) {
        assert.match(heading, /<w:bookmarkStart /);
        assert.doesNotMatch(heading, /<wpc:wpc>/);
      }
      const around = (name) => {
        const index = paragraphs.findIndex((xml) => xml.includes(`descr="${name}"`));
        return paragraphs.slice(index - 1, index + 2);
      };
      const list = around('リスト');
      assert.deepEqual(list.map(textOf), ['項目', '', '項目の後']);
      assert.deepEqual(list.map((xml) => xml.includes('<w:numPr>')), [true, false, false]);
      assert.equal(new Set(list.map((xml) => /<w:ind w:left="(\d+)"/.exec(xml)[1])).size, 1);
      const quote = around('引用図');
      assert.deepEqual(quote.map(textOf), ['引用', '', '引用の後']);
      for (const xml of quote) assert.match(xml, /<w:pBdr><w:left /);
      assert.deepEqual(around('セル図').map(textOf), ['セル', '', 'セルの後']);
      assert.deepEqual(around('小さい').map(textOf), ['本文', '', '続き']);
      const diagrams = paragraphs.filter((xml) => xml.includes('<wpc:wpc>'));
      assert.equal(diagrams.length, 7);
      for (const xml of diagrams) {
        const choice = /<mc:Choice Requires="wpc">.*?<\/mc:Choice>/.exec(xml)[0];
        assert.doesNotMatch(choice, /<wp:inline/);
        assert.match(choice, /<wp:anchor [^>]*><wp:simplePos [^>]*><wp:positionH relativeFrom="column">.*<wp:wrapNone\/>/);
        const height = Number(/<wp:extent cx="\d+" cy="(\d+)"/.exec(choice)[1]);
        assert.equal(Number(/<w:spacing w:line="(\d+)" w:lineRule="exact"\/>/.exec(xml.replace(choice, ''))[1]), Math.ceil(height / 635));
        // 図の左端は、段落の字下げに合わせる。
        const indent = Number(/<w:ind w:left="(\d+)"/.exec(xml.replace(choice, ''))?.[1] ?? 0);
        assert.ok(Math.abs(Number(/<wp:posOffset>(-?\d+)/.exec(choice)[1]) - indent * 635) <= 635);
      }
    });
  });

  /**
   * 5つの文書を1回の一括変換で DOCX にし、それぞれの構造を確かめる。全文書に、PDF と共有する設定（A5横・余白・ヘッダー/フッター・出力置換）、
   * 利用者の CSS（h2 の色と文字サイズ）、--restrict-local-files を付ける（各確認と干渉しない）。同じ設定で settings を標準出力へ書く
   * 変換を並行して行い、ファイルへの出力とバイト列が一致することも確かめる。
   * structures: 見出し・強調・コード・外部リンク（関係ID）・文書内リンク（しおり）・入れ子のリスト・開始番号・タスクリスト・
   *   表（見出し行の繰り返し・行の分割禁止・右揃え）・コード（改行・タブ）・数式（行内・独立・揃え）・脚注・画像（PNGはそのまま）・
   *   水平線・目次フィールド・文書のタイトル。警告なし。
   * edge: 脚注の自己参照・同じ脚注への複数の参照・不正なhref、空の表、寸法0の要素、空白を含むURL、結合セル、閉じたdetails、
   *   数式や入れ子のリストで始まるリスト項目（Wordが修復しない構造で、時間がかからないこと）。
   * spacing: <br>の直後の空白、連続する引用・コードの枠、インラインコードの文字サイズ、行の高さ、壊れた画像、white-space: pre、
   *   本文より高い画像の縮小、画像を含む段落の孤立行制御。
   * equation: OMMLへ変換できない数式は、その式だけ画像にして警告し、他の式は数式のまま。
   * settings: 用紙（A5横）・余白・ヘッダー（右揃え、タイトルの差し込み）・フッター（ページ番号のフィールド）・本文とタイトルの出力置換、
   *   --css の見出しの色と文字サイズが Word の見出しスタイルになること、ワークスペース外の画像を埋め込まず代替テキストにすること。
   */
  test('Markdown structures, edge cases, spacing, equations, and shared settings map to Word', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      await writeFiles(directory, {
        'docs/pixel.png': onePixelPng,
        'docs/structures.md': [
          '# Title & \\<Escapes\\>', '', '[toc]', '', '## Section', '',
          'Text with **bold**, *italic*, ~~strike~~, `code`, [a link](https://example.com/?a=1&b=2), and [back](#section).',
          '', '- one', '  - nested', '- two', '', '3. three', '4. four', '', '- [x] done', '- [ ] todo', '',
          '> quoted', '', '| Left | Right |', '| :--- | ---: |', '| a | b |', '',
          '```js', 'const x = 1;\n\tindented();', '```', '',
          'Inline $x^2$ and a fraction:', '', '$$\\frac{a}{b}$$', '',
          '$$\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}$$', '',
          'Note[^1].', '', '[^1]: Footnote text.', '', '![pixel](pixel.png)', '',
          '```mermaid', 'graph TD', '  A --> B', '```', '', '---', '', 'End.', ''
        ].join('\n'),
        'docs/edge.md': [
          'Self<sup class="footnote-ref"><a href="#fy">1</a></sup> twice<sup class="footnote-ref"><a href="#fx">2</a></sup>'
            + ' again<sup class="footnote-ref"><a href="#fx">3</a></sup> bad<sup class="footnote-ref"><a href="#%E0%A4%A">4</a></sup>', '',
          '<ol><li id="fy">loop <sup class="footnote-ref"><a href="#fy">1</a></sup></li>'
            + '<li id="fx">note <svg width="20" height="20"><rect width="20" height="20" fill="red"/></svg></li></ol>',
          '', '<table></table>', '', '<svg width="0" height="0"></svg>', '', '[spaced](<http://a b>)', '',
          '<table><tr><td rowspan="2">A</td><td colspan="2">B</td></tr><tr><td>C</td><td>D</td></tr></table>', '',
          '<details><summary>Summary</summary>Hidden body</details>', '', '- $$x=1$$', '- - nested first', ''
        ].join('\n'),
        'docs/spacing.md': [
          'First line<br>', 'second line after a break.', '', '> [!NOTE]', '> Note body.', '', '> [!TIP]', '> Tip body.', '',
          'Inline `code` here.', '', '| A |', '| - |', '| cell |', '', '<pre>first_block</pre>', '', '<pre>second_block</pre>', '',
          'Broken ![](missing.png) image.', '', 'Keep <span style="white-space:pre">  two spaces</span> here.', '',
          '<svg width="200" height="3000"><rect width="200" height="3000" fill="#9ab"/></svg>', ''
        ].join('\n'),
        'docs/equation.md': 'Angle $\\phase{-78^\\circ}$ and $y=1$.\n',
        'docs/settings.md': '# Report SecretWord\n\nBody SecretWord.\n\n## Red heading\n\n![outside](../outside.png)\n',
        'outside.png': onePixelPng,
        'export.json': JSON.stringify({ pdf: {
          format: 'A5', orientation: 'landscape', margins: { top: 20, right: 10, bottom: 20, left: 10 },
          header: '{title}', footer: 'Page {page} of {pages}', headerAlign: 'right', textReplacements: [{ pattern: 'SecretWord', replacement: 'XXX' }]
        } }),
        'custom.css': '.mve-print h2 { color: #ff0000 !important; font-size: 30pt !important; }\n',
      });
      const options = ['--config', 'export.json', '--css', 'custom.css', '--restrict-local-files'];
      const started = Date.now();
      // 標準出力への変換（同じ設定・同じ文書）を並行して行い、ファイルへの出力とバイト列が一致することを後で確かめる。
      const [result, stdout] = await Promise.all([
        run(['docs/*.md', '--format', 'docx', '--out-dir', 'out', '--json', ...options], { cwd: directory }),
        run(['docs/settings.md', '--format', 'docx', '-o', '-', ...options], { cwd: directory }),
      ]);
      // 寸法0の要素や重複登録で1件ごとに5秒待つ実装では、ここで大きく遅れる。
      assert.ok(Date.now() - started < 90_000, `conversion took ${Date.now() - started}ms`);
      assert.equal(result.code, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      const warnings = (name) => report.results.find((record) => record.input === path.join(directory, 'docs', name)).warnings;
      const read = async (name) => readZip(await readFile(path.join(directory, 'out', name)));
      const [structures, edge, spacing, equation] = await Promise.all(['structures.docx', 'edge.docx', 'spacing.docx', 'equation.docx'].map(read));
      const settings = await read('settings.docx');
      await assertWellFormed([structures, edge, spacing, equation, settings]);

      assert.deepEqual(warnings('structures.md'), []);
      for (const name of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml', 'word/numbering.xml',
        'word/footnotes.xml', 'word/settings.xml', 'word/fontTable.xml', 'word/_rels/document.xml.rels', 'docProps/core.xml']) {
        assert.ok(structures.has(name), `missing part ${name}`);
      }
      let document = structures.get('word/document.xml').toString('utf8');
      const rels = structures.get('word/_rels/document.xml.rels').toString('utf8');
      assert.match(document, /<w:p><w:pPr><w:pStyle w:val="Heading1"\/>(?:(?!<\/w:p>).)*Title &amp; &lt;Escapes&gt;/);
      assert.match(document, /<w:p><w:pPr><w:pStyle w:val="Heading2"\/>(?:(?!<\/w:p>).)*Section/);
      assert.match(document, /<w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">bold/);
      assert.match(document, /<w:i\/><w:iCs\/><\/w:rPr><w:t xml:space="preserve">italic/);
      assert.match(document, /<w:strike\/>.*strike/);
      assert.match(document, /<w:rFonts w:ascii="Consolas"[^>]*\/>[^]*?<w:t xml:space="preserve">code<\/w:t>/);
      const linkId = /<w:hyperlink r:id="(rId\d+)"/.exec(document)?.[1];
      assert.ok(linkId, 'external hyperlink is missing');
      assert.match(rels, new RegExp(`Id="${linkId}" Type="[^"]+/hyperlink" Target="https://example.com/\\?a=1&amp;b=2" TargetMode="External"`));
      const anchor = /<w:hyperlink w:anchor="([^"]+)"[^>]*><w:r>(?:<w:rPr>.*?<\/w:rPr>)?<w:t xml:space="preserve">back/.exec(document)?.[1];
      assert.ok(anchor, 'internal hyperlink is missing');
      assert.match(document, new RegExp(`<w:bookmarkStart w:id="\\d+" w:name="${anchor}"/>.*?Section`));
      assert.match(document, /<w:numPr><w:ilvl w:val="1"\/>/);
      assert.match(structures.get('word/numbering.xml').toString('utf8'), /<w:startOverride w:val="3"\/>/);
      assert.match(document, /☑ <\/w:t>.*done/);
      assert.match(document, /☐ <\/w:t>.*todo/);
      assert.match(document, /<w:tbl>.*<w:tblHeader\/>.*<\/w:tbl>/);
      assert.equal(document.match(/<w:tr>/g)?.length, document.match(/<w:trPr><w:cantSplit\/>/g)?.length);
      assert.match(document, /<w:jc w:val="right"\/><\/w:pPr><w:r>(?:<w:rPr>.*?<\/w:rPr>)?<w:t xml:space="preserve">Right/);
      assert.match(document, /<w:pStyle w:val="Code"\/>/);
      assert.match(document, /<w:br\/>.*<w:tab\/>/);
      assert.match(document, /<m:oMath><m:sSup>/);
      assert.match(document, /<m:oMathPara><m:oMath><m:f>/);
      assert.match(document, /<m:eqArr>.*<m:aln\/>/);
      assert.match(document, /<w:footnoteReference w:id="1"\/>/);
      assert.match(structures.get('word/footnotes.xml').toString('utf8'), /<w:footnote w:id="1">.*Footnote text\./);
      assert.ok([...structures.keys()].filter((name) => name.startsWith('word/media/')).length >= 2, 'local image and Mermaid image');
      assert.ok([...structures.values()].some((data) => data.equals(onePixelPng)), 'a PNG image is embedded byte-for-byte');
      assert.match(document, /<w:bottom w:val="single"/);
      assert.match(document, /<w:instrText xml:space="preserve"> TOC \\o "1-6" \\h \\z \\u <\/w:instrText>/);
      assert.match(structures.get('docProps/core.xml').toString('utf8'), /<dc:title>Title &amp; &lt;Escapes&gt;<\/dc:title>/);

      document = edge.get('word/document.xml').toString('utf8');
      assert.equal(document.match(/<w:footnoteReference /g)?.length, 2);
      assert.equal(document.match(/w:instr=" NOTEREF _mveFn\d+ \\f \\h "/g)?.length, 2);
      for (const name of document.match(/NOTEREF (_mveFn\d+)/g)?.map((text) => text.slice(8)) ?? []) {
        assert.match(document, new RegExp(`<w:bookmarkStart w:id="\\d+" w:name="${name}"/>`));
      }
      assert.doesNotMatch(edge.get('word/footnotes.xml').toString('utf8'), /<w:footnoteReference /);
      assert.equal([...edge.keys()].filter((name) => name.startsWith('word/media/')).length, 1);
      for (const table of document.match(/<w:tbl>.*?<\/w:tbl>/g) ?? []) {
        assert.match(table, /<w:gridCol /);
        assert.match(table, /<w:tr>/);
      }
      assert.match(document, /<w:gridSpan w:val="2"\/>/);
      assert.match(document, /<w:vMerge w:val="restart"\/>.*<w:vMerge\/>/);
      assert.match(edge.get('word/_rels/document.xml.rels').toString('utf8'), /Target="http:\/\/a%20b\/" TargetMode="External"/);
      assert.match(document, /▶ <\/w:t>.*Summary/);
      assert.doesNotMatch(document, /Hidden body/);
      assert.ok((document.match(/<w:numPr><w:ilvl w:val="0"\/>/g)?.length ?? 0) >= 2, 'outer list items keep their bullets');

      document = spacing.get('word/document.xml').toString('utf8');
      const styles = spacing.get('word/styles.xml').toString('utf8');
      assert.match(document, /<w:br\/><\/w:r><w:r><w:t xml:space="preserve">second line/);
      assert.match(document, /Note body\.(?:(?!Tip body).)*<w:spacing w:before="0" w:after="0" w:line="120" w:lineRule="exact"\/>(?:(?!Note body).)*Tip body/);
      assert.match(document, /<w:sz w:val="18"\/><w:szCs w:val="18"\/><\/w:rPr><w:t xml:space="preserve">code<\/w:t>/);
      assert.match(styles, /<w:pPrDefault><w:pPr><w:spacing w:after="\d+" w:line="352" w:lineRule="atLeast"\/>/);
      assert.match(styles, /w:styleId="Code">(?:(?!<\/w:style>).)*w:line="288" w:lineRule="atLeast"/);
      assert.match(styles, /w:styleId="MveTable">(?:(?!<\/w:style>).)*<w:pPr><w:spacing w:after="0"\/><\/w:pPr>/);
      assert.match(document, /first_block(?:(?!second_block).)*w:line="120" w:lineRule="exact"(?:(?!first_block).)*second_block/);
      assert.doesNotMatch(document, /\[image\]/);
      assert.match(document, /Broken <\/w:t><\/w:r><w:r><w:t xml:space="preserve">image\./);
      assert.match(document, /<w:t xml:space="preserve">  two spaces<\/w:t>/);
      const extent = /<wp:extent cx="(\d+)" cy="(\d+)"\/>/.exec(document);
      assert.ok(extent, 'tall image is embedded');
      assert.ok(Number(extent[2]) <= (297 - 30) * 36000, `image height ${extent[2]} EMU exceeds the page body`);
      assert.ok(Math.abs(Number(extent[1]) / Number(extent[2]) - 200 / 3000) < 0.01, 'aspect ratio is kept');
      assert.match(document, /<w:widowControl w:val="0"\/>(?:(?!<\/w:p>).)*<w:drawing>/);

      assert.ok(warnings('equation.md').some((warning) => /could not be converted to a Word equation .*phase/.test(warning)));
      document = equation.get('word/document.xml').toString('utf8');
      assert.match(document, /<w:drawing>/);
      assert.match(document, /<m:oMath>.*y.*<\/m:oMath>/);
      assert.ok(equation.has('word/media/image1.png'));
      assert.ok(warnings('settings.md').some((warning) => /outside/.test(warning)));
      document = settings.get('word/document.xml').toString('utf8');
      assert.match(document, /<w:pgSz w:w="11906" w:h="8391" w:orient="landscape"\/>/);
      assert.match(document, /<w:pgMar w:top="1134" w:right="567" w:bottom="1134" w:left="567"/);
      assert.doesNotMatch(document, /SecretWord/);
      assert.match(document, /Body XXX\./);
      assert.match(settings.get('word/header1.xml').toString('utf8'), /<w:jc w:val="right"\/>.*Report XXX/);
      const footer = settings.get('word/footer1.xml').toString('utf8');
      assert.match(footer, /Page <\/w:t>.*<w:fldSimple w:instr=" PAGE ">.*<w:fldSimple w:instr=" NUMPAGES ">/);
      assert.doesNotMatch(footer, /\{page\}/);
      assert.match(settings.get('docProps/core.xml').toString('utf8'), /<dc:title>Report XXX<\/dc:title>/);
      const settingsStyles = settings.get('word/styles.xml').toString('utf8');
      assert.match(settingsStyles, /w:styleId="Heading2">(?:(?!<\/w:style>).)*<w:color w:val="FF0000"\/>/);
      assert.match(settingsStyles, /w:styleId="Heading2">(?:(?!<\/w:style>).)*<w:sz w:val="60"\/>/);
      assert.ok(![...settings.keys()].some((name) => name.startsWith('word/media/')), 'no image may be embedded');
      assert.match(document, /\[outside\]/);

      // 標準出力へはバイナリのまま書き、同じ入力と設定からはファイルへの出力と同じバイト列になる。
      assert.equal(stdout.code, 0, stdout.stderr);
      const file = await readFile(path.join(directory, 'out', 'settings.docx'));
      assert.equal(file.toString('latin1', 0, 2), 'PK');
      assert.ok(stdout.bytes.equals(file), 'standard output carries the same DOCX bytes');
    });
  });
});
