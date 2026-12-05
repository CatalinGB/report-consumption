# Monthly utility history

Status: live in the admin dashboard `kalio-contoare/utilitati` (view
**Utilități · evoluție lunară**).

This document explains how the monthly graphs are built, what is exact and what
is missing, and how to rebuild the history. It contains no live values, entity
ids, addresses or provider account data; those stay in HA and in the private
deployment directory.

## What the view shows

- **Consum lunar** — one bar chart per utility. Electricity and water use the
  change in the meter index between months; gas uses the **billed kWh** from the
  provider invoice.
- **Index lunar** — one line chart per meter. The point is the index reading for
  that month.
- **Facturat și plătit** — actual invoice amounts in RON: gas invoices,
  electricity A invoices (imported historical series) and maintenance payments.
  Electricity B has no invoice archive; only its last invoice is shown.
- **Sumar** — current balances and the total to pay.
- **Sursă și acoperire** — per-meter source, available history, and gaps.

Policy: **actual invoices and payments only**. No estimated cost is plotted.
A missing provider feed is a gap in the chart, not a zero.

## Data model

One numeric helper per meter and metric:

| Helper | State class | Chart use |
|---|---|---|
| `sensor.meter_<meter>_index` | `total_increasing` | `state` for the index line; `change` for consumption |
| `sensor.meter_<meter>_invoice` | `measurement` | `mean` for the invoice amount in RON |
| `sensor.meter_<meter>_paid` | `measurement` | `mean` for maintenance payments in RON |
| `sensor.meter_<meter>_billed_kwh` | `measurement` | `mean` for gas billed consumption in kWh |

A historical-only invoice series with no reliable live date can be imported as
an **external statistic** (`meter_invoice:<meter>`) and used directly in
`statistics-graph`, instead of creating a helper that would blend the old and new
invoice values. The current last invoice can still be a template-sensor tile.

Why this shape:

- A `statistics-graph` monthly **mean** of a sensor that changes mid-month
  blends the old and new values. For an index, `state` is the month-end reading
  and `change` is the index difference, which is the consumption.
- Gas readings include estimates and regularisations. The index can go down
  (for example an estimate followed by a lower actual reading), so the gas
  consumption chart uses the invoice kWh instead of the index difference. The
  index line still shows the reading and the correction.
- Invoice and payment sensors are measurements. They are only available in the
  month the invoice/payment belongs to, so the monthly mean is that amount and
  not a value carried over from the previous month.

The live deployment creates these as config-flow Template Helpers. The public
example is [`ha/meter_history.example.yaml`](../ha/meter_history.example.yaml).

## Backfill

History is imported with the recorder statistics import command
(`recorder/import_statistics`), through the HA MCP or the Spook wrapper when
installed. The rows are monthly, timestamped at the first day of the month in
the HA timezone.

### Index series

```yaml
metadata:
  has_mean: false
  has_sum: true
  name: "meter-a index"
  source: recorder
  statistic_id: sensor.meter_a_index
  unit_of_measurement: kWh
  unit_class: energy
  mean_type: 0
stats:
  - start: "2026-09-01T00:00:00+03:00"
    state: 1000
    sum: 0
  - start: "2026-10-01T00:00:00+03:00"
    state: 1129
    sum: 129
```

- `state` is the reading; `sum` is a **monotonic** cumulative consumption.
- Start `sum` at 0. Add the positive difference between consecutive readings.
- If a reading drops (estimate correction or meter reset), keep `sum` unchanged;
  the `state` line shows the drop, but `change` for that month is 0.
- The first month has `change = 0`; it is the baseline.

### Invoice / payment series

```yaml
metadata:
  has_mean: true
  has_sum: false
  name: "meter-a invoice"
  source: recorder
  statistic_id: sensor.meter_a_invoice
  unit_of_measurement: RON
  mean_type: 1
stats:
  - start: "2026-10-01T00:00:00+03:00"
    mean: 123.45
```

- RON has no `unit_class` in this HA version; omit it.
- kWh uses `unit_class: energy`.
- Include `mean_type: 1`; the recorder warns when it is missing.

Before replacing a series, clear the existing statistics for that sensor id
with `recorder/clear_statistics`, then import the full series. Do not append a
second overlapping series.

The gas deployment used a private provider export with monthly readings (m³)
and invoices (kWh and RON) covering Dec 2023–Nov 2026. Those values stay in HA
and in the private deployment directory; they are not in this repository. The
public example uses placeholder data only.

Electricity A also has a provider export:

- monthly index readings in kWh, Jun 2025–Oct 2026, plus the November 2026
  submission;
- monthly invoices, Jul 2025–Nov 2026. The export amounts were in **bani**;
  divide by 100 to get RON. The last value matched the live provider entity,
  which is the conversion check.
- When a month has both a `Regularizare` and an `Autocitire`, keep the latest
  reading in that month. Do not create two rows for the same month.
- Missing months (for example Oct 2025 and Dec 2025) are gaps, not zero. The next
  reading's `change` spans the gap; the chart note says so.
- The invoice series has no reliable live invoice date in the integration, so it
  is imported as an **external statistic** such as
  `meter_invoice:<meter>` and used directly by `statistics-graph`. The current
  last invoice remains a template-sensor tile.
- Invoices may be estimates or regularisations. The money chart uses the
  invoice total, not the consumption implied by the reading difference.

The provider index can differ from the app's submitted delta after corrections.
The chart uses the provider reading; the coverage card says so.

## External water meter

A meter with `reading_mode: external` has no reporter submission form. The
example automation
[`ha/water_external_snapshot.example.yaml`](../ha/water_external_snapshot.example.yaml)
publishes a **silent** monthly submission from its source index on the 1st/2nd,
for the period that opened on the 28th. `silent: true` and `external` make the
company preflight skip it; it never proposes or sends anything.

The first snapshot has no previous index, so consumption starts with the second
snapshot. After an admin reset marker (`period: "reset"`) or a missing previous
index attribute, the automation falls back to the meter's configured baseline
instead of treating the marker as a reading. `index`, `previous_index` and
`delta` are published as numbers. If the source index drops below the usable
previous index or configured baseline, the automation stops and notifies the
admin instead of publishing a reset.

## Dashboard cards

- `statistics-graph`, `period: month`, `days_to_show` 400 (or 1200 for the gas
  history).
- Index: `chart_type: line`, `stat_types: [state]`.
- Consumption: `chart_type: bar`, `stat_types: [change]`; gas billed kWh uses
  `mean`.
- Money: `chart_type: bar`, `stat_types: [mean]`.
- Graph cards use `grid_options: {columns: "full", rows: 4}`. A sections grid
  does not reflow cards, so a half-width graph becomes unreadable on a phone.
- The view is admin-only (`kalio-contoare` has `require_admin: true`).

The sanitized view is
[`ha/dashboard-utilitati.example.yaml`](../ha/dashboard-utilitati.example.yaml).
The live dashboard is storage-mode: write it through the Lovelace API, never by
editing `.storage`.

## Verification

- `ha_get_history(source=statistics)` for each sensor; check `state`, `change`
  and `mean`, not the raw entity history.
- The first month is a baseline (`change = 0`).
- A correction to a past period must overwrite the same month row, not add a
  second row.
- After an HA restart or MQTT replay there must be no duplicate rows.
- Gas: the September estimate and October correction must be visible in the
  index line; the consumption chart must use the invoice kWh.
- Privacy: the view must not show an address or contract attribute. Use template
  sensors (state and unit only) in tiles and charts, not the provider entities.

## Known limits

- Electricity B has no invoice archive in HA; only the last invoice is shown.
  Electricity A has a provider export (readings + invoices), including the
  Oct/Dec 2025 reading gaps.
- The water meter without a provider feed has no invoice; its money series is
  empty, not estimated.
- The building-maintenance payments are a separate **Întreținere** category, not
  a water invoice. The e-bloc HTML bar chart contains pixel heights, not amounts;
  it cannot be backfilled without a numeric month + lei export (or the JSON
  behind the page). Until then, the current water value can be kept in an
  editable `input_number` for the summary; it is not plotted as a monthly series.
- The external water consumption starts after the first full month of
  snapshots.
- Gas readings may include estimates and regularisations; the index line shows
  them, the billed kWh chart uses the invoice. The live gas history covers
  Dec 2023–Nov 2026.
- Our own submitted history is only as deep as the retained MQTT topics. Do not
  invent months that were never reported.
