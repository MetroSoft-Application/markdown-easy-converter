/**
 * @fileoverview 描画済みのHTML本文からEPUB 3を作る。実行境界: Node（CLI）。HTMLからXHTMLへの変換だけブラウザーのページで行う。
 * 本文は1つのXHTML、目次は見出し（h1〜h3）から作る。画像とフォントはパッケージ内のファイルにする。
 * EPUBに入れられない参照（ほかのファイルへのリンク、取得できない画像）は外して警告する。
 */
import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import { createZip, type ZipEntry } from './docx/zip';
import type { LocalImagePolicy } from './localFiles';
import { embedLocalImages, printHeadingColor, stripUnsafeMarkup } from './pdf';
import { escapeHtml } from './shared/escapeHtml';
import type { EditorTheme } from './shared/protocol';

/** EPUBの作成に必要な本文・CSS・メタデータ。 */
export interface EpubExportRequest {
    /** 描画に使ったブラウザーのページ。HTMLからXHTMLへの変換に使う。 */
    page: Page;
    /** 描画済みの本文HTML。 */
    html: string;
    /** 本文のCSS（印刷用と同じもの）。数式以外のフォントは除いて使う。 */
    css: string;
    /** 利用者のCSS。組み込みのCSSより後ろに置く。 */
    customCss?: string;
    /** 見出しの色のテーマ（PDFと同じ）。 */
    editorTheme?: EditorTheme;
    /** 文書のタイトル。 */
    title: string;
    /** 文書の言語（BCP 47）。 */
    language: string;
    /** 作成者。 */
    authors?: readonly string[];
    /** 説明。 */
    description?: string;
    /** キーワード。 */
    keywords?: readonly string[];
    /** 相対画像の基準にする文書のパス。 */
    documentPath: string;
    /** ローカル画像の読み込み方針と警告の通知先。 */
    imagePolicy: LocalImagePolicy;
    /** 警告の通知先。 */
    onWarning: (message: string) => void;
    /** 取消しの通知。 */
    signal?: AbortSignal;
    /** リモート画像の取得全体にかける時間の上限（ミリ秒）。省略時はPDFの生成と同じ60秒。過ぎた画像は代替テキストになる。 */
    renderTimeoutMs?: number;
    /** 更新日時（dcterms:modified）。省略時は現在時刻。 */
    now?: Date;
}

/** EPUBに入れられる画像の種類と拡張子。 */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/webp': 'webp'
};
/** EPUBに入れられるフォントの種類と拡張子。 */
const FONT_TYPES: Readonly<Record<string, string>> = {
    'font/woff2': 'woff2', 'font/woff': 'woff', 'font/ttf': 'ttf', 'font/otf': 'otf'
};
/** リモート画像の取得を待つ時間（PDFと同じ5秒）。 */
const REMOTE_IMAGE_TIMEOUT_MS = 5_000;
/** リモート画像として受け付ける大きさの上限。受信中に超えた時点で打ち切る。 */
const REMOTE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** リモート画像を同時に取得する数。応答しない画像が多いときに、待ち時間が画像の数に比例して延びないようにする。 */
const REMOTE_IMAGE_CONCURRENCY = 4;
/** リモート画像の取得全体の既定の上限（PDFの生成の既定と同じ）。 */
const DEFAULT_RENDER_TIMEOUT_MS = 60_000;
/** EPUBに入れられないが、ブラウザーで読めるためPNGへ変換する画像の種類。 */
const CONVERTIBLE_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/bmp', 'image/x-icon', 'image/avif']);

/** ブラウザーのページで変換した本文。 */
interface PreparedBody {
    /** `<main>`を含むXHTMLの本文（`<body>`の中身）。画像の`src`は`mve-epub-resource:番号`に置き換えてある。 */
    body: string;
    /** 画像の元の`src`と代替テキスト。番号は`src`の置き換えと同じ順。 */
    images: { src: string; alt: string }[];
    /** 目次にする見出し。 */
    headings: { level: number; id: string; text: string }[];
    /** 外したリンクの数。 */
    removedLinks: number;
}

/**
 * ブラウザーのページで実行し、HTML本文をXHTMLへ変換する。ページの外の変数を参照しない（page.evaluateで渡すため）。
 * @param markup - 無害化と画像の埋め込みを済ませたHTML本文。
 * @returns 変換した本文と、画像・見出し・外したリンクの情報。
 */
function prepareEpubBody(markup: string): PreparedBody {
    const doc = new DOMParser().parseFromString(`<!doctype html><html><body><main class="mve-print">${markup}</main></body></html>`, 'text/html');
    const images: { src: string; alt: string }[] = [];
    for (const image of Array.from(doc.querySelectorAll('img'))) {
        images.push({ src: image.getAttribute('src') ?? '', alt: image.getAttribute('alt') ?? '' });
        image.setAttribute('src', `mve-epub-resource:${images.length - 1}`);
        image.removeAttribute('srcset');
        // 作成者の手元のパスをEPUBへ残さない。
        image.removeAttribute('data-original-src');
        if (!image.hasAttribute('alt')) image.setAttribute('alt', '');
    }
    // Mermaidの図（SVG）は色をCSS変数で指定している。CSS変数に対応しない読書アプリでは黒くなるため、
    // SVGの先頭要素のstyleで定義された値へ置き換える。
    for (const svg of Array.from(doc.querySelectorAll('svg'))) {
        const variables = new Map<string, string>();
        for (const declaration of (svg.getAttribute('style') ?? '').split(';')) {
            const match = /^\s*(--[\w-]+)\s*:\s*(.+?)\s*$/.exec(declaration);
            if (match) variables.set(match[1], match[2]);
        }
        /** 値の中のvar()を置き換える。入れ子の参照も、変わらなくなるまで繰り返して置き換える。 */
        const resolve = (value: string): string => {
            let current = value;
            for (let round = 0; round < 10; round += 1) {
                const next = current.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g,
                    (whole, name: string, fallback: string | undefined) => variables.get(name) ?? fallback?.trim() ?? whole);
                if (next === current) break;
                current = next;
            }
            return current;
        };
        for (const element of [svg, ...Array.from(svg.querySelectorAll('*'))]) {
            for (const attribute of Array.from(element.attributes)) {
                if (attribute.value.includes('var(')) element.setAttribute(attribute.name, resolve(attribute.value));
            }
        }
    }
    let removedLinks = 0;
    for (const link of Array.from(doc.querySelectorAll('a[href]'))) {
        // 他の文書へのリンクは描画器が`href="#"`と`data-mve-link`に置き換えている（結合で本の中へ向け直したものは属性が外れる）。
        const local = link.hasAttribute('data-mve-link');
        if (!local && /^(?:#|https?:|mailto:)/i.test(link.getAttribute('href') ?? '')) continue;
        for (const name of ['href', 'data-mve-link', 'data-mve-workspace-rooted']) link.removeAttribute(name);
        removedLinks += 1;
    }
    const used = new Set(Array.from(doc.querySelectorAll('[id]')).map((element) => element.id));
    const headings: { level: number; id: string; text: string }[] = [];
    let next = 1;
    for (const heading of Array.from(doc.querySelectorAll('h1, h2, h3'))) {
        if (!heading.id) {
            while (used.has(`mve-epub-heading-${next}`)) next += 1;
            heading.id = `mve-epub-heading-${next}`;
            used.add(heading.id);
        }
        // 数式の読み上げ用の重複した文字と見出しの記号は、目次の文字に含めない。
        const clone = heading.cloneNode(true) as Element;
        for (const hidden of Array.from(clone.querySelectorAll('.katex-mathml, .mve-heading-anchor'))) hidden.remove();
        headings.push({ level: Number(heading.tagName.slice(1)), id: heading.id, text: (clone.textContent ?? '').replace(/\s+/g, ' ').trim() });
    }
    const serialized = new XMLSerializer().serializeToString(doc.body);
    return {
        body: serialized.slice(serialized.indexOf('>') + 1, serialized.lastIndexOf('</body>')),
        images, headings, removedLinks
    };
}

/**
 * パッケージに入れるファイル（画像・フォント）を集める。同じ内容は1つのファイルにまとめる。
 */
class ResourceSet {
    /** 内容のハッシュから、パッケージ内のパス。 */
    private readonly byHash = new Map<string, string>();
    /** 集めたファイル。 */
    readonly entries: { href: string; type: string; data: Buffer }[] = [];

    /**
     * ファイルを加える。
     * @param folder - 置くフォルダ（`images`または`fonts`）。
     * @param type - メディアタイプ。
     * @param extension - 拡張子。
     * @param data - 内容。
     * @returns パッケージ内のパス（content.xhtmlとstyle.cssからの相対パス）。
     */
    add(folder: string, type: string, extension: string, data: Buffer): string {
        const hash = createHash('sha256').update(data).digest('hex');
        const existing = this.byHash.get(hash);
        if (existing) return existing;
        const count = this.entries.filter((entry) => entry.href.startsWith(`${folder}/`)).length;
        const href = `${folder}/${folder === 'images' ? 'image' : 'font'}${count + 1}.${extension}`;
        this.byHash.set(hash, href);
        this.entries.push({ href, type, data });
        return href;
    }
}

/**
 * data URLを種類と内容に分ける。
 * @param url - data URL。
 * @returns 種類（小文字）と内容。data URLでなければundefined。
 */
function decodeDataUrl(url: string): { type: string; data: Buffer } | undefined {
    const match = /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,(.*)$/is.exec(url.trim());
    if (!match) return undefined;
    let data: Buffer;
    try {
        data = match[3] ? Buffer.from(match[4], 'base64') : Buffer.from(decodeURIComponent(match[4]), 'utf8');
    } catch {
        // %の並びが壊れたdata URLは読めない画像として扱い、変換全体は止めない。
        return undefined;
    }
    return { type: match[1].toLowerCase(), data };
}

/**
 * 画像の種類を内容の署名から決める。宣言された種類（拡張子やContent-Type）は誤っていることがあるため、SVGの判定にだけ使う。
 * @param data - 画像の内容。
 * @param declared - 宣言された種類（小文字）。
 * @returns メディアタイプ。画像と判定できなければundefined。
 */
function sniffImageType(data: Buffer, declared: string): string | undefined {
    if (data.length >= 8 && data.readUInt32BE(0) === 0x89504E47) return 'image/png';
    if (data.length >= 3 && data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF) return 'image/jpeg';
    if (data.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
    if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    if (data.toString('latin1', 0, 2) === 'BM') return 'image/bmp';
    if (data.length >= 4 && data.readUInt32BE(0) === 0x00000100) return 'image/x-icon';
    if (data.toString('latin1', 4, 8) === 'ftyp' && /^avi[fs]$/.test(data.toString('latin1', 8, 12))) return 'image/avif';
    const head = data.toString('utf8', 0, 4096).replace(/^\uFEFF/, '');
    if (/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml';
    return declared === 'image/svg+xml' && /<svg[\s>]/i.test(head) ? declared : undefined;
}

/**
 * リモート画像を取得する。
 * @param url - http(s)のURL。
 * @param signal - 取消しの通知（利用者の取消しと、取得全体の期限）。
 * @param cancel - 利用者の取消し。これで止まった場合は例外を投げ、期限で止まった場合はundefinedを返す。
 * @returns 宣言された種類と内容。取得できない場合や上限を超える場合はundefined。
 */
async function fetchRemoteImage(url: string, signal: AbortSignal, cancel?: AbortSignal): Promise<{ type: string; data: Buffer } | undefined> {
    try {
        const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS)]) });
        if (!response.ok || !response.body) return undefined;
        const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (Number(response.headers.get('content-length')) > REMOTE_IMAGE_MAX_BYTES) {
            await response.body.cancel();
            return undefined;
        }
        // 大きさの宣言がない応答もあるため、受信しながら上限を確かめる。
        const chunks: Uint8Array[] = [];
        let total = 0;
        const reader = response.body.getReader();
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            total += chunk.value.length;
            if (total > REMOTE_IMAGE_MAX_BYTES) {
                await reader.cancel();
                return undefined;
            }
            chunks.push(chunk.value);
        }
        return { type, data: Buffer.concat(chunks) };
    } catch {
        cancel?.throwIfAborted();
        return undefined;
    }
}

/**
 * EPUBに入れられない画像（BMP・ICO・AVIF）を、ブラウザーで読み込んでPNGにする。ページの外の変数を参照しない（page.evaluateで渡すため）。
 * @param dataUrl - 画像のdata URL。
 * @returns PNGのdata URL。読み込めない場合はundefined。
 */
async function convertToPng(dataUrl: string): Promise<string | undefined> {
    try {
        const image = new Image();
        image.src = dataUrl;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        canvas.getContext('2d')?.drawImage(image, 0, 0);
        return canvas.toDataURL('image/png');
    } catch {
        return undefined;
    }
}

/**
 * 値の並びを、同時に実行する数を限って非同期に変換する。結果は元の並びと同じ順になる。
 * @param items - 変換する値。
 * @param limit - 同時に実行する数。
 * @param task - 変換。
 * @returns 変換の結果。
 */
async function mapWithLimit<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let next = 0;
    /** 次の値を取り、なくなるまで変換する。 */
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;
            results[index] = await task(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

/**
 * XML 1.0で使えない文字（一部の制御文字、対になっていないサロゲート、U+FFFE・U+FFFF）を取り除く。
 * HTMLでは表示されないこれらの文字が1つでも残ると、読書アプリがXHTMLを開けなくなる。
 * @param xml - XMLの文書。
 * @returns 使えない文字を除いた文書。
 */
function removeInvalidXmlCharacters(xml: string): string {
    return xml.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

/**
 * EPUB用のCSSを作る。数式（KaTeX）以外のフォントは除き（本文は読書アプリのフォントで表示する）、
 * CSSの中のdata URLはパッケージ内のファイルにする。
 * @param css - 本文のCSS。
 * @param resources - ファイルの追加先。
 * @returns EPUB用のCSS。
 */
function epubCss(css: string, resources: ResourceSet): string {
    return css
        .replace(/@font-face\s*\{[^}]*\}/g, (rule) => /font-family\s*:\s*["']?KaTeX_/i.test(rule) ? rule : '')
        // Marpのスライドを除く条件。EPUBにスライドは入らない。この書き方（:notの中の子孫セレクター）に
        // 対応しない読書アプリでは規則ごと無視され、コードの色分けが消えるため取り除く。
        .replace(/:not\(\.marpit \*\)/g, '')
        .replace(/url\(\s*(["']?)(data:[^"')]*)\1\s*\)/g, (whole, _quote: string, url: string) => {
            const decoded = decodeDataUrl(url);
            if (!decoded) return whole;
            const font = FONT_TYPES[decoded.type];
            const image = IMAGE_TYPES[decoded.type];
            if (font) return `url("${resources.add('fonts', decoded.type, font, decoded.data)}")`;
            if (image) return `url("${resources.add('images', decoded.type, image, decoded.data)}")`;
            return whole;
        });
}

/**
 * 見出しから目次（入れ子の`<ol>`）を作る。
 * @param headings - 見出し。
 * @param title - 見出しがない場合に使う項目の文字。
 * @returns `<ol>`要素。
 */
function tocList(headings: PreparedBody['headings'], title: string): string {
    /** 目次の1項目と、その下の項目。 */
    interface TocNode { heading: PreparedBody['headings'][number]; children: TocNode[] }
    if (headings.length === 0) return `<ol><li><a href="content.xhtml">${escapeHtml(title)}</a></li></ol>`;
    const root: TocNode[] = [];
    const stack: { level: number; children: TocNode[] }[] = [{ level: 0, children: root }];
    for (const heading of headings) {
        while (stack[stack.length - 1].level >= heading.level) stack.pop();
        const node: TocNode = { heading, children: [] };
        stack[stack.length - 1].children.push(node);
        stack.push({ level: heading.level, children: node.children });
    }
    /** 項目の並びを`<ol>`にする。 */
    const render = (nodes: readonly TocNode[]): string => `<ol>${nodes.map(({ heading, children }) =>
        `<li><a href="content.xhtml#${escapeHtml(encodeURIComponent(heading.id))}">${escapeHtml(heading.text || heading.id)}</a>`
        + `${children.length > 0 ? render(children) : ''}</li>`).join('')}</ol>`;
    return render(root);
}

/**
 * 描画済みのHTML本文からEPUB 3を作る。
 * @param request - 本文・CSS・メタデータ。
 * @returns EPUBのバイト列。
 */
export async function renderEpub(request: EpubExportRequest): Promise<Buffer> {
    const resources = new ResourceSet();
    let markup = stripUnsafeMarkup(request.html);
    markup = await embedLocalImages(markup, request.documentPath, request.imagePolicy);
    request.signal?.throwIfAborted();
    const prepared = await request.page.evaluate(prepareEpubBody, markup);
    if (prepared.removedLinks > 0) {
        request.onWarning(`${prepared.removedLinks} link(s) to other files were removed; EPUB can contain links only within the book or to the web.`);
    }
    let body = prepared.body;
    // リモート画像は同時に数枚ずつ取得し、全体の期限を過ぎた画像は取得できなかったものとして扱う。
    const deadline = AbortSignal.timeout(request.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS);
    const fetchSignal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
    const sources = await mapWithLimit(prepared.images, REMOTE_IMAGE_CONCURRENCY, async (image) =>
        /^https?:/i.test(image.src) ? fetchRemoteImage(image.src, fetchSignal, request.signal) : decodeDataUrl(image.src));
    request.signal?.throwIfAborted();
    for (const [index, image] of prepared.images.entries()) {
        const source = sources[index];
        let type = source && sniffImageType(source.data, source.type);
        let data = source?.data;
        if (data && type && CONVERTIBLE_IMAGE_TYPES.has(type)) {
            const png = await request.page.evaluate(convertToPng, `data:${type};base64,${data.toString('base64')}`);
            const decoded = png ? decodeDataUrl(png) : undefined;
            type = decoded?.type;
            data = decoded?.data;
        }
        const extension = type && IMAGE_TYPES[type];
        const marker = `mve-epub-resource:${index}`;
        if (data && type && extension) {
            const href = resources.add('images', type, extension, data);
            body = body.replace(`src="${marker}"`, () => `src="${href}"`);
            continue;
        }
        request.onWarning(`An image was replaced by its alternative text because it could not be included in the EPUB: ${image.src.startsWith('data:') ? 'embedded image' : image.src}`);
        // 置換文字列の`$`が特殊文字として解釈されないよう、関数で置き換える。
        body = body.replace(new RegExp(`<img\\b[^>]*\\bsrc="${marker}"[^>]*/>`), () => `<span class="mve-epub-missing-image">${escapeHtml(image.alt)}</span>`);
    }
    const headingColor = printHeadingColor(request.editorTheme);
    const css = epubCss(request.css, resources)
        + `\n.mve-print h1, .mve-print h2, .mve-print h3, .mve-print h4, .mve-print h5, .mve-print h6 { color: ${headingColor}; }`
        + (request.customCss ? `\n${request.customCss}` : '');
    const language = escapeHtml(request.language);
    const title = escapeHtml(request.title);
    const content = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n`
        + `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${language}" xml:lang="${language}">\n`
        + `<head><meta charset="UTF-8"/><title>${title}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>\n`
        + `<body>${body}</body>\n</html>\n`;
    const nav = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n`
        + `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${language}" xml:lang="${language}">\n`
        + `<head><meta charset="UTF-8"/><title>${title}</title></head>\n`
        + `<body><nav epub:type="toc" id="toc"><h1>${title}</h1>${tocList(prepared.headings, request.title)}</nav></body>\n</html>\n`;
    // 同じ文書からは同じ識別子になるよう、内容から決める（UUIDの形にする）。
    const hash = createHash('sha256').update(request.title).update('\0').update(content).digest('hex');
    const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${(8 | (parseInt(hash[16], 16) & 3)).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    const modified = (request.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const contentProperties = [/<svg\b/.test(body) ? 'svg' : '', /<math\b/.test(body) ? 'mathml' : ''].filter(Boolean).join(' ');
    const metadata = [
        `<dc:identifier id="book-id">urn:uuid:${uuid}</dc:identifier>`,
        `<dc:title>${title}</dc:title>`,
        `<dc:language>${language}</dc:language>`,
        ...(request.authors ?? []).map((author) => `<dc:creator>${escapeHtml(author)}</dc:creator>`),
        ...(request.description ? [`<dc:description>${escapeHtml(request.description)}</dc:description>`] : []),
        ...(request.keywords ?? []).map((keyword) => `<dc:subject>${escapeHtml(keyword)}</dc:subject>`),
        `<meta property="dcterms:modified">${modified}</meta>`
    ];
    const manifest = [
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
        `<item id="content" href="content.xhtml" media-type="application/xhtml+xml"${contentProperties ? ` properties="${contentProperties}"` : ''}/>`,
        '<item id="style" href="style.css" media-type="text/css"/>',
        ...resources.entries.map((entry, index) => `<item id="resource${index + 1}" href="${entry.href}" media-type="${entry.type}"/>`)
    ];
    const opf = `<?xml version="1.0" encoding="UTF-8"?>\n`
        + `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="${language}">\n`
        + `<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n${metadata.join('\n')}\n</metadata>\n`
        + `<manifest>\n${manifest.join('\n')}\n</manifest>\n`
        + `<spine><itemref idref="content"/></spine>\n</package>\n`;
    const container = `<?xml version="1.0" encoding="UTF-8"?>\n`
        + `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">`
        + `<rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>\n`;
    const entries: ZipEntry[] = [
        // EPUBの規則: mimetypeは先頭に無圧縮で置く。
        { name: 'mimetype', data: 'application/epub+zip', store: true },
        { name: 'META-INF/container.xml', data: container },
        { name: 'EPUB/package.opf', data: removeInvalidXmlCharacters(opf) },
        { name: 'EPUB/nav.xhtml', data: removeInvalidXmlCharacters(nav) },
        { name: 'EPUB/content.xhtml', data: removeInvalidXmlCharacters(content) },
        { name: 'EPUB/style.css', data: css },
        ...resources.entries.map((entry) => ({ name: `EPUB/${entry.href}`, data: entry.data }))
    ];
    return createZip(entries);
}
