# Runbook — Report Consumption

## Topology

```text
phone / browser
  -> Flespi MQTT over WSS
  -> Mosquitto bridge on the home host
  -> Home Assistant MQTT integration
  -> HA automations (reminders, review, company submission)
```

MQTT is the data source of truth for houses, meters, readings and submissions.
Home Assistant is a consumer and the orchestration operator. The static Pages
app never reads HA. In **schema 3** MQTT carries meter data only; notification
routes, provider entity ids, SMTP services and contract values live in a
private HA file, never in the retained config.

## Roles

| Role | Responsibility | Notification path |
|---|---|---|
| **Index submitter** | Reads meters and submits indexes for an assigned meter | ntfy (generic, PII-free) |
| **Company submitter** | Reviews proposals, edits configuration, authorizes company submission | Pushover to `kalioPhone` (`script.notify_admin`) |

The role labels are stable. Transport tokens are still named `reporter`/`admin`
in Flespi; the submission payload uses `submitted_by: index_submitter` or
`company_submitter`. HA also accepts legacy `reporter`/`admin` during migration.

## Normal operation

1. The company submitter publishes the retained schema 3 config from
   `admin.html`.
2. The index submitter submits a reading from the reporter page. The retained
   `last/<meter>` pointer is updated.
3. The index submitter publishes the non-retained `meters/casa/event/index`
   event. HA `new_index_notify` notifies the company submitter with the meter,
   house, index and period and a link labelled **Open administration**.
4. `company_preflight` writes a retained `proposed` status for meters whose
   private `company.<meter>.mode` is `approve` or `email`. It does not notify.
5. HA reminders run at 10:00. `index_submitter` meters call
   `script.notify_index_submitter` (generic ntfy); `company_submitter` meters call
   `script.notify_admin` (Pushover to `kalioPhone`). Reminders skip
   `reading_mode: external` meters.
6. The company submitter opens **Propuneri companie** and presses **Aprobă** or
   **Suprimă**. The app publishes a non-retained command.
7. Approve is blocked unless `input_boolean.publicare_companie` is on, the
   retained proposal is still current, and the company/window checks pass.
8. At 10:05 the close alert sends one admin message if a window closed in the
   last 24h and the meter is still unreported.

A submission for the period makes the next reminder and close alert skip that
meter. A late submission still counts. A positive company status for the period
(`proposed`, `sending`, `forwarded`, `accepted`, `suppressed`, `blocked`,
`error`) also counts as reported: the index reached the company even if the
app's `last` pointer is stale. `reopened` and `invalidated` do not count. The
company-status entity reads the single retained `status/<meter>/current` topic,
so a restart cannot replay an older period over a newer one.

`company_preflight` ignores a `last` pointer whose period is not the meter's
current reporting window, so a stale retained pointer cannot recreate an old
proposal after every restart. An unavailable or missing submission sensor is
treated as **unknown**, not as unreported, and produces no reminder.

## Private mapping (schema 3)

Schema 3 removes `notifications`, `meters[].notify`, `meters[].reporting`,
`meters[].source.entity_id` and `meters[].forwarding` from MQTT. The replacement
is one private HA template sensor, `sensor.meter_operations`:

```yaml
template:
  - sensor:
      - name: Meter operations
        unique_id: meter_operations_private
        state: "ok"
        attributes:
          routes:
            electricity-a:
              target: index_submitter
            water-c:
              target: company_submitter
          company:
            electricity-a:
              mode: approve
              number_entity: number.example
              submit_button: button.example
              citire_entity: sensor.example_citire
              index_entity: sensor.example_index
            water-c:
              mode: email
              smtp_service: notify.example_catd
              contract_holder: "<private>"
              contract_address: "<private>"
              cod_client: "<private>"
              center: "<private>"
          sources:
            water-a: sensor.example_water_index
```

See `ha/meter_operations.example.yaml` for the documented example. Copy it to a
private HA package, fill it in, and never commit or publish the filled copy.

- `routes.<meter>.target`: `index_submitter` or `company_submitter`. Missing
  entries default to `company_submitter`.
- `company.<meter>.mode`: `none`, `approve` or `email`. `none` disables both
  preflight and submission for that meter.
- `sources.<meter>`: current-index entity for external meters. Only the water
  sent watcher reads it, notification-only.

## Global company gate

```text
input_boolean.publicare_companie
```

- **off = suppressed**, the safe default.
- `initial: false` returns it to suppressed after every HA restart.
- It gates only the final company submission. Readings, reminders, water
  notifications and preflight proposals continue while it is off.
- It cannot stop a provider that submits outside HA.

Create it once, either through **Settings → Devices & services → Helpers** or
by importing `ha/helpers.yaml`. Do not define the same helper twice.

## Company submission

Flow:

1. `company_preflight.yaml` writes `proposed` only when `company.mode` is
   `approve`/`email` and the status is not already
   `accepted`/`forwarded`/`suppressed`/`sending` (or an `uncertain` error).
2. The admin page writes a non-retained, QoS 1 command to
   `meters/casa/command/<meter>/<period>`.
3. `company_submit.yaml` verifies:
   - the retained status is still `proposed`, same period, same numeric index;
   - the command `index` is numeric and the command `at` is at most 10 minutes
     old;
   - the proposal was written before the command;
   - the global gate is on.
4. Provider mode (`mode: approve`): check `citire_permisa`, write `sending`, set
   the number, wait 2 seconds, press the button and wait up to 45 seconds for
   the company index. If `index_entity` is the same entity as `number_entity`,
   the result is `forwarded` (verify manually), never a false `accepted`.
5. E-mail mode (`mode: email`): require a configured window and a full
   date + time + period check; reject outside the window; reject
   `range_state: refuse`; allow `ok`/`unknown`/`warn` only through the explicit
   approve command. Write `sending`, call `script.company_send_email`, and
   write `forwarded` only after SMTP returned. On failure write `error`
   (`uncertain: true`) and notify.
6. Status becomes `accepted`, `forwarded`, `blocked`, `error` or `suppressed`.

**Never turn the global switch on until the private mapping for that meter has
been verified.** `suppress` is always safe.

`suppress` writes a durable retained `suppressed` status with `cancelled_at`.
A later approve for the same period sees `suppressed` and refuses. Suppress
does not overwrite `accepted`/`forwarded`, so it cannot hide a send that already
happened. Commands are serialized by `mode: queued`; a suppress cannot interrupt
a send already in progress, but any approve that starts afterwards is refused.

### CATD e-mail safety

CATD-specific details are in [`catd-email.md`](catd-email.md). The short rule
is: no window, no send; no explicit approve, no send; no ambiguous retry after
an `uncertain` SMTP error without checking the mailbox first.

## Flespi tokens

- The reporter/admin tokens are origin-locked to the Pages origin.
- The home token is backend-only (`origins: []`).
- The master token is never used by a browser or HA.
- Rotate one token at a time; verify the new one before deleting the old.
- Current master work: create a new Flespi Master token, store it in the password
  manager, update the token-minting environment, and record the expiry date.
- The home bridge token rotation is `node tools/flespi-rotate-home.js`, followed
  by copying `ha/flespi-bridge.conf` to the Unraid path and restarting Mosquitto.

## Bridge

Live bridge file:

```text
/path/to/mosquitto/config/extensions/flespi-bridge.conf
```

Key directives:

```conf
try_private false
notifications false
```

`try_private true` uses Mosquitto's private bridge handshake and Flespi rejects
it. `notifications true` installs an LWT on `$SYS/broker/connection/...`, which
the scoped home token cannot publish. Both caused earlier `not authorised` /
`Topic Name invalid` errors.

Restart and inspect:

```bash
docker restart mosquitto
docker logs --tail 40 mosquitto | grep -Ei 'flespi|bridge|not author|topic'
```

The home broker should also have persistence enabled so retained discovery and
local messages survive a broker restart:

```conf
persistence true
persistence_location /mosquitto/data/
```

Mount `/mosquitto/data` as a persistent volume before relying on this.

## New-index notification

The index submitter publishes a non-retained, QoS 1 event:

```text
meters/casa/event/index
```

`ha/new_index_notify.yaml` accepts `submitted_by: index_submitter` or legacy
`reporter`, and calls `script.notify_admin` with meter/house/index/period and an
admin link labelled **Open administration**. It is the only user → admin new
index notification; `company_preflight` no longer duplicates it.

## ntfy notifications

```text
script.notify_index_submitter -> script.ntfy_notify
  -> rest_command.ntfy_publish
  -> https://ntfy.sh/<topic> (one HTTPS POST)
```

The publish URL lives only in the HA secret `ntfy_url` (full URL including the
topic) and in `.env.ntfy` for the CLI tools. It is never in this repository, in
MQTT or in a message. Reload REST commands after editing the YAML. Full setup
and rotation are in [`notifications.md`](notifications.md).

The JSON body includes `actions` with the `action_label`, so the reminder shows
a visible **Deschide pagina de raportare** button.

If ntfy is unreachable the reminder for that day is lost; the admin Pushover
path is independent. If Pushover fails, `script.notify_admin` raises an error
instead of reporting success; callers in loops use `continue_on_error` so the
loop continues.

## Health

```bash
npm run healthcheck
```

It reads `meters/casa/status/ha-heartbeat` from Flespi. HA publishes the
heartbeat every five minutes locally; the bridge must forward it. A stale or
missing heartbeat means HA → bridge → Flespi is broken.

Schedule it on the Unraid host, for example every 15 minutes, and notify on a
non-zero exit.

## Backup

```bash
npm run backup
```

Writes a mode-600 JSON export under `backups/` (gitignored). It contains config,
submissions, last pointers, status and photos. Keep at least until the next
reading cycle + 5 days; 13 months is the recommended default. Offsite backup is
deliberately deferred.

Restore is not automated yet; do not delete the Flespi retained topics before a
tested restore exists.

## Migration to schema 3

1. Read the existing schema-2 config.
2. Map `reporting: smart|sensor` to `reading_mode: external`; otherwise
   `manual`.
3. Copy `notify` targets into `routes`, `forwarding` into `company`, and
   `source.entity_id` into `sources` in the private HA file.
4. Drop `notify`, `reporting`, `source`, `forwarding` and `notifications` from
   the MQTT payload.
5. Publish schema 3 from the admin page. Keep the old config in a private
   backup until one full cycle succeeds.
6. Deploy this HA package after step 5. The browser app now normalizes and
   publishes schema 3; `event/index` is published after each successful
   index-submitter submission.
7. Create the private `sensor.meter_operations` mapping before enabling company
   submission; provider entities and contract data are not in MQTT.

## Common incidents

### Reporter page shows “Waiting for configuration”

- Check the bridge log for `not authorised` / `Topic Name invalid`.
- Verify `sensor.meters_config` in HA has a fresh `updated_at`.
- Verify the retained config has `schema: 3` and `meters[].reading_mode`.
- Republish the config from the admin page.

### Dashboard sensors missing after HA/Mosquitto restart

- Republish the retained discovery payloads from `ha/discovery/`, for example:

  ```bash
  mosquitto_pub -h <broker> -r \
    -t homeassistant/sensor/submission_water_c/config \
    -f ha/discovery/submission_water_c.json
  ```

- Use MQTT Explorer if `mosquitto_pub` is not installed.
- Enable Mosquitto persistence and mount its data volume.
- There is no `script.publish_meter_discovery` in this package; the JSON files
  are the recovery source.

### Monthly utility graphs are empty or show the wrong month

- The view uses Template Helpers, not the provider entities:
  - index helpers must be `state_class: total_increasing`;
  - invoice/payment helpers must be `state_class: measurement`.
- Card stat types:
  - index line: `state`;
  - consumption: `change` on the index helper; gas billed kWh uses `mean`;
  - invoices/payments: `mean`.
- The first month is a baseline (`change = 0`). A reading drop (estimate
  correction) shows `change = 0`; the index line still shows the drop. Gas
  consumption intentionally uses the invoice kWh, not the m³ index delta.
- A gas invoice-month sensor is available only in the invoice month; there is
  no bar until the invoice arrives.
- A water meter with an external source uses the silent snapshot on the 1st/2nd;
  its first full consumption month starts with the second snapshot.
- A water meter without a provider invoice has an empty money category by
  design; do not add an estimate.
- Electricity A invoices are a historical external statistic
  (`meter_invoice:<meter>`), because the integration has no invoice date. The
  provider export may be in **bani**; divide by 100 to RON. Its index readings
  use the latest reading per month; missing months are gaps, not zero, and the
  next bar spans the gap.
- The e-bloc HTML bar chart contains only pixel heights, not amounts; do not
  convert heights to lei. Import only a numeric month + lei export (or the JSON
  behind the page). The current water value may live in an editable
  `input_number` for the summary, but it must not be plotted as a monthly
  history.
- To rebuild a series, clear its statistics and import the monthly rows again:
  index rows use `state` plus a monotonic `sum`; invoice/payment rows use
  `mean`. RON has no `unit_class`; kWh uses `unit_class: energy`; include
  `mean_type` where accepted. See
  [`docs/monthly-history.md`](monthly-history.md).

### Reminder missing for an external meter

- Expected: `reading_mode: external` meters are skipped by the manual reminder
  and by the close alert.
- Check `sensor.meters_config` has the new field, not the legacy `reporting`.
- Check `sensor.meter_operations.routes` has the intended target; a missing
  route defaults to `company_submitter`.

### Reminder missing for a manual meter

- Check `sensor.submission_<meter>`: a missing or `unavailable` entity is
  skipped by design; `unknown` on a registered entity counts as "not submitted
  yet" and does not suppress the reminder.
- Check the window open/close day and time.
- Check the automation trace; one malformed meter is skipped, not fatal.

### ntfy notification missing

- Check the automation trace; `script.ntfy_notify` must call
  `rest_command.ntfy_publish`.
- Check the HA log for a `rest_command.ntfy_publish` error (DNS, TLS, HTTP
  status). HA needs outbound HTTPS to `ntfy.sh`.
- Verify the phone is subscribed to the current topic after a rotation.
- The admin Pushover path is independent; a missing ntfy message means the
  index submitter may not have been reminded.

### Company button not available

- `citire_permisa` is false or the integration is outside its live window.
- The number/button entities are `unavailable`; the submission is blocked by
  design.
- Do not bypass this with a direct service call; wait for the provider window.
- If `index_entity` is the same as `number_entity`, a result of `forwarded` is
  expected; verify in the provider portal.

### E-mail attempt failed or is uncertain

- A retained `error` with `uncertain: true` means HA could not confirm the SMTP
  result. Check the CATD mailbox before any retry.
- Do not re-approve automatically; `company_preflight` refuses to overwrite an
  uncertain error. Confirm the mail was not sent, then clear the retained status
  (delete the status topic or publish a fresh `proposed` status) before a manual
  retry. `suppress` alone is durable and will not re-propose.
- A stuck `sending` means HA stopped between the SMTP call and the `forwarded`
  publish. Verify the mailbox before clearing it; do not assume it failed.
- `blocked` with `outside the email reporting window` means the full
  date + time + period check failed.

### Suppressed proposal still shows

- `suppress` writes a durable retained status. The admin page shows the retained
  state; refresh or reconnect if the badge is stale.
- An approve command for a suppressed period is refused.

### Verify a provider submission

`company_submit` now checks the provider integration's
`ultima_citire_transmisa` / `ultima_citire_transmisa_la` attributes as well as
the index entity state. The retained status records:

- `provider_last_index` and `provider_last_at` when available;
- `confirmed: true` and `state: accepted` only when the provider index matches;
- `state: forwarded` when the button was pressed but confirmation is missing.

The admin **Companie → Status companie** table shows a **Furnizor** column with
the provider's last transmitted index and timestamp. Verify the provider portal
as the final source of truth; `forwarded` is not a confirmation.

### Fix a baseline date or period

A monthly meter uses the **period** of the previous reading, not the moment the
previous submission was made. If a late or corrected reading was booked as the
current month, the range becomes nonsense (for example, a full month of
consumption compared over three days).

1. Open **Configurare** and find the meter's **Perioada citirii de bază**.
2. Set it to the period the baseline reading actually belongs to (usually the
   previous month), for example `2026-09`.
3. If the reading was also wrong, use **Raportare → Invalidează** on the bad
   history row. This removes the reading, writes an `invalidated` status and
   republishes `last` with `silent: true` so HA does not create a duplicate
   proposal. The period can then be reported again.
4. If the company status for the period is `suppressed`, use
   **Companie → Status companie → Redeschide**. This writes `reopened`; it does
   not send anything. A new proposal still needs a fresh reading and explicit
   approval.
5. Never widen `refuse_margin` to make a bad interval pass. If
   `refuse_margin >= typical_month`, the admin page shows a configuration
   warning because a full month of extra consumption would be accepted.

`range_state: config_error` means the page could not calculate a trustworthy
interval. The reading is blocked on purpose; fix the baseline before reporting.

### Restore discovery and the private mapping after a broker loss

If HA shows restored/unavailable `sensor.meters_config`,
`sensor.submission_*` or `sensor.company_status_*`, the retained discovery
payloads were lost. Republish the discovery config for each live entity (same
`unique_id` as the entity registry) and then republish the retained config,
`last/<meter>` and `status/<meter>/<period>` payloads from the broker. The
`npm run healthcheck:state` check verifies the result.

The company flow also needs the private `sensor.meter_operations` mapping. It is
a YAML template sensor with `routes`, `company` and `sources` attributes; copy
the private file into the HA configuration (for example a package) and reload
template entities. Do not put that mapping in MQTT or Git.

### Check MQTT and HA consistency

The app writes retained `last/<meter>` pointers; HA mirrors them through
`sensor.submission_<meter>`. If HA misses a retained message, the app can show a
reading that the company flow never sees.

```bash
RC_HA_URL=http://homeassistant:8123 RC_HA_TOKEN=... npm run healthcheck:state
```

The check compares the retained config/`last` pointers with the HA discovery
sensors and exits non-zero on a period, index or config mismatch. It also
compares the company status index with the `last` index for the same period, so
a provider-side correction that was not mirrored into the submission record is
reported. It also fails when `sensor.meter_operations` is missing or has no
`company` mapping.

### Reset a meter and restart the flow

The admin **Raportare → Reset raportare** action clears the known
`submission`, `status` and `photo` retained topics and replaces `last` with a
retained `reset` marker. The marker keeps the HA submission sensor known (so
reminders can resume) while failing `company_preflight` safely. The next reading
then starts the HA reminder/preflight/proposal flow again.

- It never undoes a provider-side submission.
- It refuses to reset when a status is `sending`, `accepted`, `forwarded` or an
  uncertain `error`; verify the provider portal first.
- The config baseline is not changed. Clear or correct it separately if the
  physical meter was replaced.
- If HA did not create a proposal after a manual reading, use **Reîncearcă HA**
  on the latest history row. This republishes `last/<meter>`; it does not create a
  second submission.

### Compatibility with the deployed reporter

The reporter page is already on the index submitter's phone. Keep invite links,
`localStorage` keys, installation ids, token roles and existing MQTT fields
working. New config fields must be optional with safe defaults, and legacy
`reporter`/`admin` roles and fields must remain accepted until the live data is
migrated. Test against the real retained config before deployment.

### Wrong reading

- Use the reporter/admin correction path for the same meter+period.
- A correction supersedes the company proposal.
- If already submitted to the company, verify the provider's correction process;
  the app cannot undo a provider-side submission.

### Phone offline / no reminder

- ntfy/Pushover delivery is external. The close alert still reaches the company
  submitter through Pushover.
- Check device notification permission and quiet hours.

## Still required before calling this mature

- Fill the private `sensor.meter_operations` with real routes/company/sources.
- Import `company_send_email` and publish the water-c status/submission
  discovery.
- Re-mint the reporter token to allow `event/index`, or use the current token
  only after its ACL is updated.
- Deploy the updated `ntfy_notify`, `notify_index_submitter` and `notify_admin`
  scripts, and add `rest_command.ntfy_publish` to `configuration.yaml`.
- Confirm the index submitter and the admin have the ntfy app subscribed to the
  topic.
- Set the real provider windows and baselines (kept private).
- Confirm the admin Pushover target is `kalioPhone`.
- Enable Mosquitto persistence.
- Create the new Flespi Master and rotation calendar.
- Run one real cycle across House B, gas and water.
- Decide whether offsite backup is needed.
