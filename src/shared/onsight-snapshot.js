// Shape of app_data/onsight_sync_v1, written by scripts/onsight-sync (GitHub Actions)
// and read by the site, which applies it through the same path as the Excel master import.
export const ONSIGHT_SNAPSHOT_VERSION = 1;

// Snapshot rows back to the row shape JapanMasterImport.fromSource() reads (used by the site).
export function snapshotRows(snapshot) {
  if (typeof snapshot?.rowsJson === 'string') {
    try {
      const rows = JSON.parse(snapshot.rowsJson);
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(snapshot?.rows) ? snapshot.rows : [];
}

export function snapshotSource(snapshot) {
  return snapshotRows(snapshot).map(([code, barcode, name, imgUrl, origin, itemKind, active]) => ({
    code,
    primaryBarcode: barcode,
    name,
    imgUrl,
    origin,
    itemKind,
    isActive: active ? 'Yes' : 'No'
  }));
}

export function snapshotUsable(snapshot) {
  return !!snapshot && snapshot.version === ONSIGHT_SNAPSHOT_VERSION && snapshot.complete === true && snapshotRows(snapshot).length > 0 && typeof snapshot.revision === 'string';
}
