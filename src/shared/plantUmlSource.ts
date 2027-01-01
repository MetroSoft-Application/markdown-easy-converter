/**
 * @fileoverview PlantUMLのソースの判定と整形、配色の生成、エラー画像の読み取りを行う純粋関数。
 * 実行境界: Nodeとブラウザーの両方（DOMとファイルを使わない）。
 * 不変条件: 利用者のソースは書き換えず、`@startuml`の直後へ行を足すだけにする。失敗理由にソース本文を含めない。
 */

/** PlantUMLとして描画するコードブロックの言語名。 */
export const PLANTUML_LANGUAGES: ReadonlySet<string> = new Set(['plantuml', 'puml']);

/** 図の配色。`--mermaid-theme`の値から`auto`を除いたもの。 */
export type PlantUmlTheme = 'default' | 'dark' | 'neutral';

/** 配色1組。 */
interface PlantUmlPalette {
    /** 図の背景。 */
    bg: string;
    /** 文字。 */
    fg: string;
    /** 線と、開始・終了・分岐の記号。 */
    line: string;
    /** 箱の背景。 */
    surface: string;
    /** 箱の中で区別する部分（クラスの種別の印）の背景。 */
    surfaceAlt: string;
    /** 箱の枠。 */
    border: string;
    /** リンクの文字。 */
    link: string;
}

/** 1つの文書に並ぶMermaidの図とそろうよう、リンク以外はpeleWorker.tsのpalettesと同じ色にする。 */
export const PLANTUML_THEMES: Readonly<Record<PlantUmlTheme, PlantUmlPalette>> = {
    default: { bg: '#ffffff', fg: '#1f1f1f', line: '#1f1f1f', surface: '#f3f3f3', surfaceAlt: '#e6e6e6', border: '#8a8a8a', link: '#0000ff' },
    dark: { bg: '#100f0f', fg: '#cecdc3', line: '#cecdc3', surface: '#1c1b1a', surfaceAlt: '#282726', border: '#403e3c', link: '#4385be' },
    neutral: { bg: '#ffffff', fg: '#303030', line: '#404040', surface: '#f2f2f2', surfaceAlt: '#e7e7e7', border: '#8a8a8a', link: '#0000ff' }
};

/** 図の開始の行（`@startuml`、`@startmindmap`など）。 */
const START_LINE = /^[ \t]*@start[a-z]+/im;
/**
 * 見た目を変える指定。文書側の色と混ざると文字が読めなくなり得るため、1つでもあれば配色を当てない。
 * 画面の下書き（salt）は背景だけが変わって文字の色が変わらず、creoleは`<style>`を本文として表示するため、同じ扱いにする。
 */
const OWN_STYLE = /^[ \t]*(?:@startsalt\b|salt\b|@startcreole\b|skinparam\b|<style\b|!theme\b|!include)/im;
/** 同梱したJavaScript版のエンジンが、未対応と示さずに壊れた図を返す種類。ほかの未対応の種類はplantUmlErrorReasonが見分ける。 */
const UNSUPPORTED_START = /^[ \t]*@start(ditaa|latex|math)\b/im;

/**
 * エンジンへ渡せる形に整える。GitLabなどと同じく、`@startuml`を省いた本文も受け付ける。
 * @param source - コードブロックの本文。
 * @returns 改行をLFにそろえ、必要なら`@startuml`と`@enduml`で包んだソースと、前に足した行数。描けない内容なら失敗理由。
 */
export function wrapPlantUmlSource(source: string): { source: string; addedLines: number } | { error: string } {
    const normalized = source.replace(/\r\n?/g, '\n');
    // エンジンは空の図を何も描かれていないSVGにする。白紙で気づけないことを避ける。
    const content = normalized.replace(/\/'[\s\S]*?'\//g, '').replace(/^[ \t]*(?:'|@(?:start|end)[a-z]).*$/gim, '');
    if (!content.trim()) return { error: 'PlantUML source is empty.' };
    // エンジンは最初の図だけを描く。残りを黙って落とさないよう失敗にし、分け方を示す。
    if (/^[ \t]*@end[a-z]+[\s\S]*^[ \t]*@start[a-z]/im.test(normalized)) {
        return { error: 'A PlantUML code block can contain only one diagram. Use one code block per diagram.' };
    }
    const starts = START_LINE.test(normalized);
    const unsupported = UNSUPPORTED_START.exec(normalized)?.[1].toLowerCase();
    if (unsupported) return { error: `PlantUML @start${unsupported} is not supported.` };
    return starts ? { source: normalized, addedLines: 0 } : { source: `@startuml\n${normalized}\n@enduml`, addedLines: 1 };
}

/**
 * 文書側に、図全体の見た目の指定があるかを判定する。
 * @param source - PlantUMLのソース。
 * @returns 配色を当ててはならない場合にtrue。
 */
export function hasOwnPlantUmlStyle(source: string): boolean {
    return OWN_STYLE.test(source);
}

/**
 * 配色を当てた図に、配色にない色があるかを判定する。`class A #pink`や`<back:yellow>`など要素ごとの色の書き方は図の種類ごとに
 * 異なるため、ソースではなく描画結果で見分ける。色を変えられない数式の黒い文字も、これで見つかる。
 * @param colors - 図形、線、文字の色。
 * @param palette - 当てた配色。
 * @returns 配色にない色がある場合にtrue。
 */
export function hasForeignColor(colors: readonly string[], palette: PlantUmlPalette): boolean {
    const known = new Set([...Object.values(palette) as string[], 'none', 'transparent', '#00000000']);
    return colors.some((color) => !known.has(color.toLowerCase()));
}

/** 背景色に黒を指定する書き方。`skinparam`、`<style>`、テーマの変数`$BGCOLOR`に共通する。 */
const BLACK_BACKGROUND = /((?:background|bg)color[\s="]+)#?(?:black|(?:000){1,2})\b/gi;
/** 黒の代わりに描かせる、エンジンが省かない色。 */
export const NEAR_BLACK = '#010101';

/**
 * 黒い背景の指定を、ほぼ黒の色に置き換える。エンジンは黒い背景を、白と同じく出力から省くため、置き換えて描いた図で背景の有無を調べる。
 * @param source - PlantUMLのソース。
 * @returns 置き換えたソース。黒い背景の指定がなければundefined。
 */
export function revealBlackBackground(source: string): string | undefined {
    const revealed = source.replace(BLACK_BACKGROUND, `$1${NEAR_BLACK}`);
    return revealed === source ? undefined : revealed;
}

/**
 * 図の開始の行の直後へ、配色の行を差し込む。
 * @param source - `@start`を含むソース。
 * @param style - 差し込む`<style>`。
 * @returns 差し込んだソース。
 */
export function insertPlantUmlStyle(source: string, style: string): string {
    const match = START_LINE.exec(source);
    if (!match) return source;
    const end = source.indexOf('\n', match.index);
    return end < 0 ? source : `${source.slice(0, end + 1)}${style}\n${source.slice(end + 1)}`;
}

/**
 * 配色をPlantUMLの`<style>`にする。開始・終了の記号と並行処理の横棒は、箱と同じ淡い色では見えないため線の色で塗る。
 * @param palette - 配色。
 * @param fontFamily - CSSのフォント指定。記法を壊す文字は取り除く。空なら指定しない。
 * @returns `<style>`から`</style>`までの行。
 */
export function plantUmlStyle(palette: PlantUmlPalette, fontFamily: string): string {
    const font = fontFamily.replace(/[^\p{L}\p{N} ,_-]/gu, '').trim();
    const symbol = `BackgroundColor ${palette.line}\nLineColor ${palette.line}`;
    return `<style>
root {
BackgroundColor ${palette.bg}
FontColor ${palette.fg}
LineColor ${palette.line}
HyperlinkColor ${palette.link}
${font ? `FontName ${font}\n` : ''}}
element {
BackgroundColor ${palette.surface}
LineColor ${palette.border}
}
arrow {
LineColor ${palette.line}
}
lifeLine {
LineColor ${palette.line}
}
actor {
LineColor ${palette.line}
}
boundary {
LineColor ${palette.line}
}
control {
LineColor ${palette.line}
}
entity {
LineColor ${palette.line}
}
group {
BackgroundColor transparent
}
spot {
BackgroundColor ${palette.surfaceAlt}
LineColor ${palette.border}
}
activityBar {
${symbol}
}
circle {
${symbol}
}
</style>`;
}

/**
 * エンジンが描いたエラー画像の文字から、利用者へ示す理由を作る。
 * 構文エラーの画像は、緑（#33FF02）の文字と`[From … (line N) ]`の行を必ず持つ。図の中の同じ色や文字列と取り違えないよう、両方を条件にする。
 * @param texts - SVGの文字と色（出現順）。
 * @param addedLines - wrapPlantUmlSourceが前に足した行数。コードブロックの中の行番号に直すために引く。
 * @returns 理由。エラー画像でなければundefined。
 */
export function plantUmlErrorReason(texts: ReadonlyArray<{ text: string; color: string }>, addedLines: number): string | undefined {
    const all = texts.map((item) => item.text).join(' ');
    // 未対応の種類は、緑を使わない案内の画像になる。1行が書体の変わり目で複数の要素に分かれるため、連結して読む。
    const unsupported = /^\s*Diagram not supported by this release of PlantUML\s.*directive\s*(@start[a-z]+)\s*is not recognized/i.exec(all)?.[1];
    if (unsupported) return `PlantUML ${unsupported} is not supported.`;
    // JSONとYAMLの誤りは、この1行だけの画像になる。
    if (/^\s*Your data does not sound like (?:JSON|YAML) data\.?\s*$/i.test(all)) return 'PlantUML data is not valid.';
    if (!texts.some((item) => item.color.toLowerCase() === '#33ff02')) return undefined;
    const line = texts.map((item) => /^\[From .*\(line (\d+)\)\s*\]$/.exec(item.text.trim())?.[1]).find(Boolean);
    if (!line) return undefined;
    const place = ` (line ${Math.max(1, Number(line) - addedLines)})`;
    if (texts.some((item) => /^\s*cannot include\b/i.test(item.text))) return `PlantUML !include is not supported${place}.`;
    return `PlantUML diagram could not be rendered${place}.`;
}
