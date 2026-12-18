# Order import specification

[toc]

Each heading level and list level starts one column to the right.

## Requirements

### Processing

- Import orders from a CSV file
  - Validate each row
    - Reject rows without a customer ID
  - Report errors with line numbers
- Export monthly totals

1. Receive the file
2. Validate the file
   1. Check the header
   2. Check each row

### Review status

- [x] Draft reviewed
- [ ] Final approval

> Notes in a quote are indented as well.

## Interface

| Field | Type | Required | Example |
| --- | --- | :---: | ---: |
| customer_id | string | Yes | 001 |
| amount | number | Yes | 1250 |
| note | string | No | Free text |

## Calculation

```ts
function total(rows: Order[]): number {
    return rows.reduce((sum, row) => sum + row.amount, 0);
}
```

## Monthly totals

![Monthly totals chart](images/xlsx-sample-chart.png)

| Chart | Description |
| --- | --- |
| ![Chart in a table cell](images/xlsx-sample-chart.png) | An image inside a table cell |
