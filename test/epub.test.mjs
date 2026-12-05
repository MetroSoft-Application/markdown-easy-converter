/**
 * @fileoverview `--format epub` の出力を、EPUBのパッケージ（ZIP）の中身から検証する。
 * 実行境界: Node（node:test）。CLI を子プロセスで実行し、描画とXMLの検査にはテスト用ブラウザーを使う。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { browserPath, concurrency, needsBrowser, onePixelPng, readZip, run, runOk, withDirectory, writeFiles } from './helpers.mjs';

/**
 * XMLとXHTMLのファイルが整形式であることを、ブラウザーのXMLパーサーで確かめる。読書アプリは整形式でないXHTMLを開けない。
 * @param {Map<string, Buffer>} parts - EPUBの中身。
 */
async function assertWellFormed(parts) {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  try {
    const page = await browser.newPage();
    const items = [...parts].filter(([name]) => /\.(?:xml|opf|xhtml)$/.test(name))
      .map(([name, data]) => [name, data.toString('utf8'), name.endsWith('.xhtml') ? 'application/xhtml+xml' : 'application/xml']);
    const errors = await page.evaluate((list) => list.flatMap(([name, xml, type]) => {
      const error = new DOMParser().parseFromString(xml, type).querySelector('parsererror');
      return error ? [`${name}: ${error.textContent}`] : [];
    }), items);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

/**
 * パッケージ文書（OPF）の要素の文字を、出てくる順に取り出す。
 * @param {string} opf - パッケージ文書。
 * @param {string} tag - 要素名（`dc:creator`など）。
 * @returns {string[]} 要素の文字（XMLの文字参照は戻さない）。
 */
const texts = (opf, tag) => [...opf.matchAll(new RegExp(`<${tag}\\b[^>]*>([^<]*)</${tag}>`, 'g'))].map((match) => match[1]);

/** 1×1の24ビットBMP（ファイル見出し14バイト、情報見出し40バイト、画素4バイト）。EPUBに入れられないためPNGへの変換を確かめる。 */
const onePixelBmp = (() => {
  const bmp = Buffer.alloc(58);
  bmp.write('BM', 0, 'latin1');
  bmp.writeUInt32LE(58, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18);
  bmp.writeInt32LE(1, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(4, 34);
  bmp.set([0, 0, 255], 54);
  return bmp;
})();

describe('epub', { concurrency }, () => {
  /**
   * 1つの文書をEPUBにし、パッケージの規則と本文を確かめる。
   * パッケージ: mimetypeが先頭に無圧縮、container.xmlがパッケージ文書を指し、manifestとZIPの中身が一致し、XMLがすべて整形式。
   * メタデータ: front matterのタイトル・作成者（複数）・説明（記号はエスケープ）・キーワード、内容から決まる識別子、更新日時。
   * 本文: 見出しの目次（入れ子）が本文のidを指す。画像はパッケージ内のファイルで、BMPはPNGに変換する。
   *   取得できない画像と読めないdata URLは代替テキストと警告。XMLで使えない制御文字は取り除く。
   *   他のファイルへのリンクは外して警告する。図のCSS変数は値に置き換わり、数式と図があることをmanifestに示す。手元のパスとスクリプトを含めない。
   * CSS: 数式以外のフォントを含めず、Marp用の条件（:not(.marpit *)）を除き、見出しの色を付ける。
   */
  test('a document becomes a valid EPUB package with metadata, table of contents, images, math, and diagrams', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      await writeFiles(directory, {
        'book.md': '---\ntitle: 本のタイトル\nauthor: [著者 一, Second Author]\ndescription: 説明 & <記号>\nkeywords: alpha, beta\n---\n\n'
          + '# 第1章\n\n本文 [外部](https://example.com/) [章へ](#第2章) [別](other.md) 制御\f文字\u0001\n\n![赤](red.png)\n\n![遠隔](http://127.0.0.1:9/missing.png)\n\n'
          + '<img src="data:image/svg+xml,%E0%A4%A" alt="壊れ">\n\n![青](blue.bmp)\n\n'
          + '$$\na^2\n$$\n\n## 節\n\n```mermaid\ngraph TD\n  A --> B\n```\n\n# 第2章\n\n- [x] done\n',
        'red.png': onePixelPng,
        'blue.bmp': onePixelBmp,
      });
      const converted = await run(['book.md', '-o', 'book.epub', '--no-config'], { cwd: directory });
      assert.equal(converted.code, 0, converted.stderr);
      assert.match(converted.stderr, /1 link\(s\) to other files were removed/);
      assert.match(converted.stderr, /An image was replaced by its alternative text because it could not be included in the EPUB: http:\/\/127\.0\.0\.1:9\/missing\.png/);
      const bytes = await readFile(path.join(directory, 'book.epub'));
      // mimetypeは先頭のエントリーで、無圧縮（方式0）・拡張欄なし。
      assert.equal(bytes.readUInt16LE(8), 0);
      assert.equal(bytes.toString('latin1', 30, 38), 'mimetype');
      assert.equal(bytes.readUInt16LE(28), 0);
      assert.equal(bytes.toString('latin1', 38, 58), 'application/epub+zip');
      const parts = readZip(bytes);
      await assertWellFormed(parts);
      assert.match(parts.get('META-INF/container.xml').toString('utf8'), /full-path="EPUB\/package\.opf"/);

      const opf = parts.get('EPUB/package.opf').toString('utf8');
      assert.deepEqual(texts(opf, 'dc:title'), ['本のタイトル']);
      assert.deepEqual(texts(opf, 'dc:creator'), ['著者 一', 'Second Author']);
      assert.deepEqual(texts(opf, 'dc:description'), ['説明 &amp; &lt;記号&gt;']);
      assert.deepEqual(texts(opf, 'dc:subject'), ['alpha', 'beta']);
      assert.deepEqual(texts(opf, 'dc:language'), ['en']);
      assert.match(texts(opf, 'dc:identifier')[0], /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.match(opf, /<meta property="dcterms:modified">\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z<\/meta>/);
      assert.match(opf, /<item id="content" href="content\.xhtml" media-type="application\/xhtml\+xml" properties="svg mathml"\/>/);
      const manifest = [...opf.matchAll(/href="([^"]+)"/g)].map((match) => `EPUB/${match[1]}`).sort();
      const files = [...parts.keys()].filter((name) => name.startsWith('EPUB/') && name !== 'EPUB/package.opf').sort();
      assert.deepEqual(manifest, files);

      const content = parts.get('EPUB/content.xhtml').toString('utf8');
      const nav = parts.get('EPUB/nav.xhtml').toString('utf8');
      const tocLinks = [...nav.matchAll(/<a href="content\.xhtml#([^"]+)">([^<]*)<\/a>/g)].map((match) => [decodeURIComponent(match[1]), match[2]]);
      assert.deepEqual(tocLinks.map(([, text]) => text), ['第1章', '節', '第2章']);
      assert.match(nav, /<li><a [^>]*>第1章<\/a><ol><li><a [^>]*>節<\/a><\/li><\/ol><\/li><li><a [^>]*>第2章<\/a><\/li>/);
      for (const [id] of tocLinks) assert.ok(content.includes(`id="${id}"`), id);
      assert.match(content, /<img src="images\/image1\.png"[^>]*alt="赤"/);
      assert.equal(parts.get('EPUB/images/image1.png').equals(onePixelPng), true);
      assert.match(content, /<span class="mve-epub-missing-image">遠隔<\/span>/);
      // 読めないdata URLは変換を止めずに代替テキストになり、BMPはPNGに変換して入る。
      assert.match(converted.stderr, /could not be included in the EPUB: embedded image/);
      assert.match(content, /<span class="mve-epub-missing-image">壊れ<\/span>/);
      assert.match(content, /<img src="images\/image2\.png"[^>]*alt="青"/);
      assert.equal(parts.get('EPUB/images/image2.png').readUInt32BE(0), 0x89504E47);
      // XMLで使えない制御文字は取り除く（整形式はassertWellFormedで確かめる）。
      assert.match(content, /制御文字/);
      assert.match(content, /<a href="https:\/\/example\.com\/">/);
      assert.match(content, /<a>別<\/a>/);
      assert.match(content, /<math\b/);
      const svg = /<svg\b[\s\S]*?<\/svg>/.exec(content)?.[0] ?? '';
      assert.ok(svg.length > 0 && !svg.includes('var('), 'the diagram colors are concrete values');
      assert.doesNotMatch(content, /data:|mve-epub-resource|data-original-src|data-mve-link|<script/);

      const css = parts.get('EPUB/style.css').toString('utf8');
      const fontFaces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
      assert.ok(fontFaces.length > 0 && fontFaces.every((rule) => /KaTeX_/.test(rule)), 'only the math fonts are included');
      assert.doesNotMatch(css, /data:|:not\(\.marpit \*\)/);
      assert.match(css, /\.mve-print h1, [^{]*\{ color: #0550ae; \}/);

      // 同じ文書からは同じ識別子になる（読書アプリが同じ本として扱う）。
      const again = await runOk(['book.md', '--format', 'epub', '-o', '-', '--no-config'], { cwd: directory });
      assert.deepEqual(texts(readZip(again.bytes).get('EPUB/package.opf').toString('utf8'), 'dc:identifier'), texts(opf, 'dc:identifier'));
    });
  });

  /**
   * リモート画像は同時に数枚ずつ取得し、--render-timeoutを全体の期限にする。応答しない画像が6枚あっても、
   * CLIは期限（3秒）で取得をやめ、すべて代替テキストになる。大きさの宣言が上限（20MB）を超える画像は受信せずに外す。
   * 経過時間はブラウザーの起動を含めずサーバー側で測る（並列のテスト実行の負荷で揺れないように）。
   * 1枚ずつ取得すると同時の要求は1つ、期限がなければ切断まで1枚5秒×2巡かかる。
   */
  test('remote images are fetched concurrently within --render-timeout and over-sized images are rejected', needsBrowser, async () => {
    /** 応答しない要求。テストの終わりに接続ごと閉じる。 */
    const hanging = [];
    let open = 0;
    let maxOpen = 0;
    let firstRequest = 0;
    let lastClose = 0;
    const server = createServer((request, response) => {
      open += 1;
      maxOpen = Math.max(maxOpen, open);
      firstRequest ||= Date.now();
      response.on('close', () => {
        open -= 1;
        lastClose = Date.now();
        if (open === 0) server.emit('idle');
      });
      if (request.url === '/big.png') {
        response.writeHead(200, { 'content-type': 'image/png', 'content-length': String(25 * 1024 * 1024) });
        response.write(onePixelPng);
        hanging.push(response);
        return;
      }
      hanging.push(response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      await withDirectory(async (directory) => {
        const images = Array.from({ length: 6 }, (_, index) => `![h${index}](${base}/hang${index}.png)`).join('\n\n');
        await writeFiles(directory, { 'book.md': `# Remote\n\n${images}\n\n![big](${base}/big.png)\n` });
        const converted = await run(['book.md', '-o', 'book.epub', '--render-timeout', '3', '--no-config'], { cwd: directory });
        assert.equal(converted.code, 0, converted.stderr);
        // 切断の通知はCLIの終了より後に届くことがあるため、すべて閉じるまで待ってから時刻を比べる。
        if (open > 0) await new Promise((resolve) => server.once('idle', resolve));
        assert.ok(maxOpen >= 2, `at most ${maxOpen} request(s) were open at once`);
        assert.ok(lastClose - firstRequest < 8_000, `the requests stayed open for ${lastClose - firstRequest} ms`);
        const content = readZip(await readFile(path.join(directory, 'book.epub'))).get('EPUB/content.xhtml').toString('utf8');
        for (const alt of ['h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'big']) {
          assert.match(content, new RegExp(`<span class="mve-epub-missing-image">${alt}</span>`), alt);
        }
        assert.equal((converted.stderr.match(/could not be included in the EPUB/g) ?? []).length, 7);
      });
    } finally {
      for (const response of hanging) response.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  /**
   * --merge で2つの文書を1冊のEPUBにする。目次に両方の見出しが入り、タイトルと作成者は先頭の文書のfront matterから取る。
   * 結合した文書へのリンクは本の中のリンクとして残る。EPUBにはページがないため、設定のヘッダーは本文に入らない。
   */
  test('--merge combines documents into one EPUB with the first document\'s metadata', needsBrowser, async () => {
    await withDirectory(async (directory) => {
      await writeFiles(directory, {
        'a.md': '---\ntitle: Merged Book\nauthor: First Author\n---\n\n# Chapter A\n\ntext a [to B](b.md)\n',
        'b.md': '---\ntitle: Ignored\nauthor: Second Author\n---\n\n# Chapter B\n\ntext b\n',
        'export.json': JSON.stringify({ pdf: { header: 'HeaderMarker {title}' } }),
      });
      await runOk(['a.md', 'b.md', '--merge', '-o', 'book.epub', '--config', 'export.json'], { cwd: directory });
      const parts = readZip(await readFile(path.join(directory, 'book.epub')));
      const opf = parts.get('EPUB/package.opf').toString('utf8');
      assert.deepEqual(texts(opf, 'dc:title'), ['Merged Book']);
      assert.deepEqual(texts(opf, 'dc:creator'), ['First Author']);
      const nav = parts.get('EPUB/nav.xhtml').toString('utf8');
      assert.deepEqual([...nav.matchAll(/<a href="content\.xhtml#[^"]+">([^<]*)<\/a>/g)].map((match) => match[1]), ['Chapter A', 'Chapter B']);
      const content = parts.get('EPUB/content.xhtml').toString('utf8');
      assert.ok(content.includes('text a') && content.includes('text b'));
      assert.match(content, /<a href="#[^"]+">to B<\/a>/);
      assert.doesNotMatch(content, /HeaderMarker/);
    });
  });
});
