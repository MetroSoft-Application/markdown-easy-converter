/**
 * @fileoverview PDFの文書情報（作成者・説明・キーワード）を、生成済みのPDFへ追記する。実行境界: Node（CLI）。
 * ChromiumのPDFは文書情報にタイトルしか書かないため、増分更新（元のバイト列の後ろに更新分を足す方法）で加える。
 * 元のバイト列は変えない。従来の相互参照表（xref）とtrailerを持つPDFだけを扱う。
 */

/** PDFの文書情報へ加える値。空の値は書かない。 */
export interface PdfDocumentInfo {
    /** 作成者（Author）。 */
    author?: string;
    /** 説明（Subject）。 */
    subject?: string;
    /** キーワード（Keywords）。 */
    keywords?: string;
}

/**
 * 文字列をPDFの文字列にする。ASCIIの印字可能文字だけならリテラル文字列、それ以外はUTF-16BEの16進文字列にする。
 * @param value - 文字列。
 * @returns PDFの文字列。
 */
function pdfTextString(value: string): string {
    if (/^[\x20-\x7e]*$/.test(value)) return `(${value.replace(/[\\()]/g, (char) => `\\${char}`)})`;
    let hex = 'FEFF';
    for (let index = 0; index < value.length; index += 1) hex += value.charCodeAt(index).toString(16).padStart(4, '0').toUpperCase();
    return `<${hex}>`;
}

/**
 * PDFの文書情報に作成者・説明・キーワードを加えたPDFを返す。
 * @param pdf - Chromiumが生成したPDF。
 * @param info - 加える値。どれも空なら入力をそのまま返す。
 * @returns 更新分を末尾に足したPDF。
 * @throws Error - 相互参照表がストリームのPDFなど、扱えない構造の場合。
 */
export function addPdfDocumentInfo(pdf: Buffer, info: PdfDocumentInfo): Buffer {
    const entries: [string, string][] = [];
    for (const [key, value] of [['Author', info.author], ['Subject', info.subject], ['Keywords', info.keywords]] as const) {
        if (value) entries.push([key, value]);
    }
    if (entries.length === 0) return pdf;
    const text = pdf.toString('latin1');
    const end = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(text);
    const trailerStart = text.lastIndexOf('trailer');
    if (!end || trailerStart < 0 || trailerStart > end.index) throw new Error('The PDF structure is not supported.');
    const trailer = text.slice(trailerStart, end.index);
    const size = /\/Size\s+(\d+)/.exec(trailer);
    const root = /\/Root\s+(\d+\s+\d+\s+R)/.exec(trailer);
    if (!size || !root) throw new Error('The PDF structure is not supported.');
    const infoRef = /\/Info\s+(\d+)\s+(\d+)\s+R/.exec(trailer);
    const id = /\/ID\s*(\[[^\]]*\])/.exec(trailer);
    let number = Number(size[1]);
    let generation = 0;
    let dictionary = '<<>>';
    if (infoRef) {
        number = Number(infoRef[1]);
        generation = Number(infoRef[2]);
        // 増分更新を重ねたPDFでは同じ番号のオブジェクトが複数あるため、最後のものを使う。
        const objects = [...text.matchAll(new RegExp(`(?:^|[\\r\\n])${number}\\s+${generation}\\s+obj\\s*(<<[\\s\\S]*?>>)\\s*endobj`, 'g'))];
        const last = objects.at(-1);
        if (!last) throw new Error('The PDF structure is not supported.');
        dictionary = last[1];
    }
    // 同じキーが2つにならないよう、既にある値は取り除いてから加える。
    for (const [key] of entries) {
        dictionary = dictionary.replace(new RegExp(`/${key}\\s*(?:\\((?:\\\\.|[^\\\\)])*\\)|<[0-9A-Fa-f\\s]*>)`, 'g'), '');
    }
    dictionary = `${dictionary.slice(0, -2)}${entries.map(([key, value]) => `\n/${key} ${pdfTextString(value)}`).join('')}>>`;
    const separator = text.endsWith('\n') ? '' : '\n';
    const objectOffset = pdf.length + separator.length;
    const object = `${number} ${generation} obj\n${dictionary}\nendobj\n`;
    const xrefOffset = objectOffset + Buffer.byteLength(object, 'latin1');
    const update = `${separator}${object}xref\n${number} 1\n${String(objectOffset).padStart(10, '0')} ${String(generation).padStart(5, '0')} n\r\n`
        + `trailer\n<</Size ${Math.max(Number(size[1]), number + 1)} /Root ${root[1]} /Info ${number} ${generation} R`
        + `${id ? ` /ID ${id[1]}` : ''} /Prev ${end[1]}>>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    return Buffer.concat([pdf, Buffer.from(update, 'latin1')]);
}
