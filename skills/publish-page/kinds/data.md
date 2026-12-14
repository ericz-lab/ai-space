# Data pages: dashboards and data reports

Use when: numbers to look at and explore: a dashboard, KPI scorecard, metrics report, sales or usage summary, survey results, or any chart-led page built from CSV/JSON data.
Words: dashboard, data report, KPI, metrics, scorecard, charts, analytics, visualize this CSV; 看板, 数据看板, 仪表盘, 数据报表, 数据报告, 指标, 图表, 可视化, 把这个表做成图.

Publish a **data page** when the work is numbers people read and filter. Its folder has
`dash.json` at the root and the data as plain CSV (or TSV, or JSON) files. You write the data and
what to show; W-Pages computes every number and draws every chart itself (no chart code, no
library, works offline), with filters, a Sources panel saying where each number comes from, "show
the data" and CSV downloads per block, and comments on a block or on one bar, point or cell. A
spreadsheet people edit is not this kind; a written report with a chart or two can be.

```
coffee/
  dash.json
  data/sales.csv          week,channel,product,bags,revenue,orders
  data/accounts.csv
```

```json
{
  "title": "Coffee sales, April to September 2026",
  "description": "Cold brew carried the summer; the online shop grows fastest.",
  "asOf": "2026-10-04",
  "sources": [
    { "id": "sales", "title": "Weekly sales", "file": "data/sales.csv",
      "note": "Point-of-sale and online shop exports; revenue before tax.", "updated": "2026-10-04",
      "columns": { "week": "date", "revenue": { "type": "number", "label": "Revenue", "format": "currency:USD" },
                   "bags": { "type": "number", "label": "Bags sold", "format": "integer" } } }
  ],
  "filters": [
    { "id": "channel", "label": "Channel", "source": "sales", "column": "channel", "type": "multi" },
    { "id": "week", "label": "Weeks", "source": "sales", "column": "week", "type": "date" }
  ],
  "blocks": [
    { "id": "revenue", "type": "stat", "title": "Revenue", "source": "sales", "y": "revenue", "x": "week", "interval": "quarter", "good": "up" },
    { "id": "aov", "type": "stat", "title": "Average order", "source": "sales", "y": "revenue", "per": "orders", "format": "currency:USD:2" },
    { "id": "trend", "type": "area", "title": "Weekly revenue by channel", "source": "sales", "x": "week", "y": "revenue", "group": "channel", "stacked": true, "span": 8 },
    { "id": "share", "type": "pie", "title": "Share by channel", "source": "sales", "x": "channel", "y": "revenue", "span": 4 },
    { "id": "coffees", "type": "bar", "title": "Revenue by coffee", "source": "sales", "x": "product", "y": "revenue", "horizontal": true },
    { "id": "summary", "type": "table", "title": "Coffees", "source": "sales", "group": "product", "columns": ["product", "bags", { "column": "revenue", "bar": true }], "sort": "-revenue", "totals": true },
    { "id": "notes", "type": "text", "title": "What stands out", "text": "- **Cold brew** doubled from April to July.\n- See *Sources* for where each number comes from." }
  ]
}
```

**Sources.** `id`, `file` (in the folder; a CSV with a header line, a TSV, or a JSON list of
objects), `title`, and always a `note` on where the numbers come from (system, export, who added
what, what is excluded) plus `updated`, and a `link` (http/https) when there is one. Rows you made
up or estimated: say so in the title ("Sample …") and note. `columns` is optional: types are
inferred (`number`, `date` as ISO `2026-09-30` / `2026-09`, else `string`); declare a column to
give it a `label`, a `format` and a `unit`, which every block using it inherits. Up to 60,000 rows
and 8 MB of data in all; aggregate before publishing when the raw data is bigger.

**Filters** apply to every block on their `source`: `select` (one value or all), `multi` (pills
or a checklist), `date` (a from–to range), `search` (text in one or more columns, `"column":
["account", "city"]`). Optional `label` and `default` (`"North"`, `["A","B"]`, `{"from": "2026-07-01"}`).

**Blocks** go in reading order on a 12-column grid: `span` 1–12 (defaults: stat 3, table and text
12, charts 6; phones stack them). Each has a stable `id` (comments are pinned to it), a `title`,
an optional `note` (a caveat beside it), and `source` (may be left out when there is one source).

- `stat`: one number. `y` with `agg` (default `sum`; `count` needs no `y`), or `per` for a ratio
  (`"y": "revenue", "per": "orders"` = revenue / orders). With a date `x` and an `interval` it shows
  the last period, the change against the one before (colored by `good`: `"up"` or `"down"`) and a
  sparkline. `target` adds a progress bar.
- `line`, `area`: `x` (a date, a number or text), `y` (a column or a list), `group` (one series per
  value), `interval` (`day`, `week`, `month`, `quarter`, `year`) to bucket dates; `stacked` areas.
- `bar`: same fields; `stacked`, `horizontal` (for long labels or rankings), `sort` (`-y` largest
  first is the default for text categories, `x`, `-x`, `y`, `none`), `limit` (top N).
- `pie`: `x` categories and one `y`; donut by default, `limit` folds the rest into "Other". Use it
  only for a few parts of one whole; prefer a bar otherwise.
- `scatter`: numeric `x` and `y`, `group` for color, `label` for each point's name.
- `table`: `columns` (names or `{ "column", "label", "format", "agg", "bar": true, "total": false }`);
  `group` to aggregate rows, `sort` (`"-revenue"`), `limit`, `totals`.
- `text`: Markdown-lite `text` (headings `#`, lists, `**bold**`, `*italic*`, `` `code` ``,
  `[links](https://…)`) for the narrative: say what the numbers mean.
- Every chart block also takes `agg` (`sum`, `avg`, `count`, `min`, `max`, `median`), `where`
  (a fixed filter, `{ "status": "Active" }`), `format`, `unit` and `height` (px).

Formats: `integer`, `number:1` (fixed decimals), `percent` (a fraction: 0.12 shows 12%),
`compact` (12.3K), `currency:USD` / `currency:CNY:0`. Write numbers in the data as plain numbers.

Good dashboards: lead with 2–4 stats that answer the question, then the charts that explain them,
then the detail tables; one sentence under the title says what the numbers say; title each block
with what it shows ("Weekly revenue by channel"); keep categories' colors meaningful by grouping on
the same column; no more than ~8 series in one chart.

Publish the folder like any page (`space pages publish ./coffee --name coffee-sales`), then check
the blocks: `curl -s <printed address>_k/check` lists any block that cannot be drawn (a column the
source does not have) — fix those, since the page shows them as broken boxes. Errors at publish
name the problem (`data_invalid`, `data_source_missing`, `data_source_invalid`,
`data_unknown_column`, …). To change the page, edit the data files or `dash.json` and publish
again under the same name; keep block ids.
