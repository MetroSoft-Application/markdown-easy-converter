/**
 * @fileoverview `--format md|textile`の検証付き変換に使う関数を、CLI本体とは別の配布ファイル（dist/syntax-conversion.cjs）へ
 * まとめるエントリー。
 * 実行境界: Node.js（CLI本体のconvertSyntaxFileが、記法変換のときだけ`require`で読み込む）。
 * 分けている理由: 描画器（marked・textile-js・KaTeXを含む）をCLI本体へ取り込むと、HTML・PDF・DOCXを含むすべての起動で
 * 本体の読み込みと構文解析が重くなる。記法変換を使わない起動では、このファイルを読み込まない。
 * 不変条件: 副作用を持たない（読み込んだだけでは何も実行しない）。CLI本体はこのファイルの型だけを参照し、実体は実行時に読み込む。
 */
export { convertPreservingPreview } from './conversionWithFallback';
export { renderMarkdownUnsafeBlocks } from './markdownRendererCore';
export { lineNumberAtOffset } from './previewEquivalence';
