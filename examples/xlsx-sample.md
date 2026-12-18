# 設計書サンプル

[toc]

この文書は Excel 方眼紙への出力を確認するためのサンプルです。**太字**、*斜体*、~~取り消し線~~、`インラインコード`、[外部リンク](https://example.com/)、[文書内リンク](#表のパターン) を含みます。

改行を含む段落の1行目<br>
改行を含む段落の2行目

## 字下げのパターン

見出し2の下の本文です。

### 箇条書き

- 第1階層の項目
  - 第2階層の項目
    - 第3階層の項目
  - 第2階層の2つ目
- 第1階層の2つ目

  項目の続きの段落です。

### 番号付きリスト

3. 開始番号が3の項目
4. 次の項目
   1. 入れ子の番号付き項目
   2. 入れ子の2つ目

### タスクリスト

- [x] 完了した作業
- [ ] 未完了の作業

### 引用

> 第1階層の引用です。
>
> > 第2階層の引用です。
>
> - 引用の中の項目

### リストの中のコードと表

- コードを含む項目

  ```ts
  function hello(name: string) {
      return `Hello, ${name}`;
  }
  ```

- 表を含む項目

  | キー | 値 |
  | --- | --- |
  | mode | strict |

## 表のパターン

| 項目 | 説明 | 数値 |
| :--- | :---: | ---: |
| name | 表示名を指定する | 001 |
| size | 文字サイズ<br>（ポイント単位） | 1/2 |
| 全角だけの長い項目名 | **太字**と`コード` | 1e3 |

<table>
  <thead><tr><th>分類</th><th colspan="2">結合した見出し</th></tr></thead>
  <tbody>
    <tr><td rowspan="2">縦に結合</td><td>A</td><td>B</td></tr>
    <tr><td>C</td><td>D</td></tr>
  </tbody>
</table>

| 画像 | 説明 |
| --- | --- |
| ![表の中の画像](images/xlsx-sample-chart.png) | セルの中の画像 |

## 画像のパターン

段落だけの画像:

![棒グラフ](images/xlsx-sample-chart.png)

文章の途中の画像 ![小さい棒グラフ](images/xlsx-sample-chart.png) の後ろにも文章が続きます。

- リストの中の画像

  ![リストの中の棒グラフ](images/xlsx-sample-chart.png)

<svg width="160" height="60" xmlns="http://www.w3.org/2000/svg"><rect x="1" y="1" width="158" height="58" fill="#E8F0FE" stroke="#4285F4"/><text x="80" y="36" text-anchor="middle" font-size="16" fill="#202124">SVG</text></svg>

```mermaid
graph LR
  A[入力] --> B[変換]
  B --> C[出力]
```

行内の数式 $E = mc^2$ と独立した数式:

$$
\int_0^1 x^2\,dx = \frac{1}{3}
$$

## コードブロック

```text
最上位のコード
    4文字の字下げは文字のまま残る
        8文字の字下げ
```

---

脚注を含む文です[^1]。

<!-- pagebreak -->

## 改ページの後

改ページの後の本文です。

- 見出しを含む項目

  #### リストの中の見出し

リストの後の本文は、リストの中の見出しに関係なく見出し2の下の列に戻ります。

> > > > > > > > > > 十段の入れ子の引用です。

[1行目のリンク](https://example.com/1)<br>
[2行目のリンク](https://example.com/2)

<table><tr><td>外側の表<table><tr><td>内側1</td><td>内側2</td></tr></table></td></tr></table>

| リンク | 画像と脚注 |
| --- | --- |
| [表のセルのリンク](https://example.com/table)<br>[2つ目のリンク](https://example.com/other) | ![最後の表の画像](images/xlsx-sample-chart.png)表の直後の脚注[^2] |

[^2]: 表の直後に置いた脚注です。

[^1]: 脚注の本文です。



