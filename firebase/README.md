# Firestore configuration

Production project: japan-price-tracker (Spark).

The deployed single-field exemption is recorded in firestore.indexes.json:
app_data / rows disables ascending, descending, and array indexes. Child map
fields inherit this exemption. The application reads order_inventory_v1 by
document ID; it never queries rows subfields. This configuration changes no
permissions and keeps the entire MYOB snapshot in one document.

This exemption was applied and verified in Firebase Console on 2026-10-26.
The GitHub Pages workflow only publishes the website; it does not apply Firebase
index settings. Keep the exemption when recreating or migrating the database.

Without the exemption the former four fields per item created 40,376 index
entries for 5,047 items, above Firestore's 40,000 limit. The writer now omits
empty name/barcode fields as an additional safeguard.

## Storage v2 (V4.23.0): quotes and PIs in their own documents

`app_data/main_config` reached Firestore's 1 MiB document limit (928 KB on
2026-11-12: products 395 KB, quotes 375 KB, PIs 97 KB). Storage v2 keeps:

| Document | Contents |
| --- | --- |
| `app_data/main_config` | products, mappings, suppliers, master import history, customer protection, non-derivable item links, `storageVersion: 2` |
| `app_data/quotes_v1` | `quotes`, `updatedAt` |
| `app_data/pi_containers_v1` | `finalPiContainers`, `updatedAt` |

`firestore.rules` allows the two new documents (read: approved users; write:
Admin, fixed keys) and refuses any `main_config` write whose result still holds
`quotes` or `finalPiContainers`, so a page that was not refreshed cannot write
the old layout back.

Rollout order (the site works in v1 until step 3):

1. Deploy the site (GitHub Pages).
2. Firebase Console → Firestore → Rules: publish `firebase/firestore.rules`.
   From here until step 3, saves to `main_config` are refused.
3. An Admin reloads the site in LIVE, downloads a full backup from the banner,
   then presses 升級儲存方式. One transaction writes both new documents and
   removes the moved fields from `main_config`.
4. Everyone reloads the site.

To roll back before step 3, publish the previous rules again. After step 3, a
full backup restore writes the three documents.

## Onsight daily sync (V4.34.0)

`.github/workflows/onsight-sync.yml` runs `scripts/onsight-sync/main.mjs` at 19:41 UTC
(05:41 Brisbane) with one backup at 21:23 UTC, and on demand. The company's Onsight
allowance (60 calls a rolling minute, 10,000 a rolling 24 hours, refused calls included)
is shared by every integration, so the job follows the rules at the top of
`scripts/onsight-sync/core.mjs`:

- allow list: only `POST /apitokens`, `GET /products?…`, `GET /products/{id}?…`, `GET /products/{id}/customfields?…`
- weekdays read only products changed since the last run (`modifiedAfter`); a full list
  (about 116 pages of 50) once a week on Sunday
- custom fields only for products new since the first full list (at most 20 a run);
  existing products take origin/kind from the site's master (last Excel import), and
  items on the Japanese suppliers' PIs count as Japanese (kind from the container number);
  a product already stored as non-Japanese that appears on a PI gets one
  `GET /products/{id}` (at most 20 a run)
- one request at a time, 2 s apart; token reused up to 6 days; one re-login per run
- any 429 stops the run at once, no retry, and blocks calls until Onsight's wait
  (or 30 minutes) has passed; Remaining-Day < 4,000 → listing only, < 2,000 → stop
- own cap: 200 calls in any rolling 24 hours (Sabrina, 11 Dec 2026). Expected use:
  about 2–15 calls a day, about 120 on Sundays
- each run logs its calls, the rolling 24-hour total and Remaining-Day

| Document | Contents | Rules |
| --- | --- | --- |
| `app_data/onsight_sync_v1` | `rowsJson` (JSON string of `[code, barcode, name, imgUrl, origin, itemKind, active]`), `revision`, `syncedAt`, `complete` | read: Admin; write: none (server only) |
| `server_private/onsight_token` | Onsight auth token | closed |
| `server_private/onsight_state` | `knownJson` (what is known per product), cursor, call log, wait-until | closed |

The job reads `app_data/main_config` (never writes it). An Admin page in LIVE applies a
new `revision` through the same path as the Excel import, with an undoable batch.

GitHub secrets: `ONSIGHT_API_KEY`, `ONSIGHT_API_SECRET`, `FIREBASE_SERVICE_ACCOUNT`.
Any change that alters how many calls the job makes must be reported to Sabrina and
approved before it goes live.
