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

## Onsight daily sync (V4.32.0)

`.github/workflows/onsight-sync.yml` runs `scripts/onsight-sync/main.mjs` every day
at 19:41 UTC (05:41 Brisbane), with backup runs at 21:23 and 02:47 UTC, and on demand from the Actions tab. It only reads
from Onsight (`POST /apitokens`, then `GET`), and writes with the Admin SDK:

| Document | Contents | Rules |
| --- | --- | --- |
| `app_data/onsight_sync_v1` | `rowsJson` (JSON string of `[code, barcode, name, imgUrl, origin, itemKind, active]` rows; one string avoids nested arrays and index-entry limits), `revision`, `syncedAt`, `complete` | read: Admin; write: none (server only) |
| `server_private/onsight_token` | Onsight auth token (valid 7 days, reused) | closed |
| `server_private/onsight_state` | `fieldsJson`: per-product custom-field cache and progress (one string) | closed |

Custom fields (Place of Production, Item Kind, Barcode) need one call per product,
so the first pass takes several days. The Onsight allowance (60 calls a minute,
10,000 a day, rolling) is shared with the company's other software, so the job is
deliberately gentle: weekdays 10 calls a minute and at most 1,500 a day (stops when
fewer than 5,000 remain); weekends 20 a minute and 4,000 a day (stops under 4,000).
Daily use is tracked in `onsight_state.usage`; once a day's sync is complete the
backup runs make no Onsight calls. Only a complete list is
published. An Admin page in LIVE applies a new `revision` through the same path as
the Excel import and records an undoable batch.

GitHub secrets: `ONSIGHT_API_KEY`, `ONSIGHT_API_SECRET`, `FIREBASE_SERVICE_ACCOUNT`
(the whole service-account JSON from Firebase Console → Project settings →
Service accounts). Without them the job exits without doing anything.
Publish `firestore.rules` so Admins can read `onsight_sync_v1`.
