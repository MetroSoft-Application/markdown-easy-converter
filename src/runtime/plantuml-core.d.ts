/**
 * @fileoverview 型定義を持たない`@plantuml/core`のうち、描画ページ（plantUmlEngine.ts）が使う範囲の型。
 * 実行境界: 型検査だけで使い、成果物には含まれない。版を上げるときは、同梱のREADMEのAPIと照らし合わせる。
 */
declare module '@plantuml/core/plantuml.js' {
    /** 描画の任意設定。 */
    interface PlantUmlRenderOptions {
        /** この大きさ（px）を超える図を失敗にする。0で検査しない。エンジンの既定は8192。 */
        maxSvgSize?: number;
    }
    /**
     * 図を描画し、SVGの文字列を渡す。要求は順番に処理され、どちらかのコールバックが1回だけ呼ばれる。
     * 構文エラーは失敗にならず、エラーの説明を描いたSVGが`onSuccess`へ渡る。
     */
    export function renderToString(
        lines: string[], onSuccess: (svg: string) => void, onError: (message: string) => void, options?: PlantUmlRenderOptions
    ): void;
}

/** Graphvizの配置エンジン。読み込むと`globalThis.Viz`へ登録し、エンジンがそれを使う。 */
declare module '@plantuml/core/viz-global.js';
/** `<:smile:>`の絵文字。読み込むと`window.PLANTUML_EMOJI`へ登録する。 */
declare module '@plantuml/core/emoji.js';
/** `!theme`の定義。読み込むと`globalThis.PLANTUML_THEMES`へ登録する。 */
declare module '@plantuml/core/themes.js';
/** `<&icon>`の図柄。読み込むと`window.PLANTUML_OPENICONIC`へ登録する。 */
declare module '@plantuml/core/openiconic.js';
