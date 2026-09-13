/**
 * IndexedDB helpers for large exports (shared by service worker + popup/journal).
 * Service workers cannot use URL.createObjectURL — UI pages download from IDB instead.
 */

const EXPORT_IDB_NAME = "devtools-mcp-exports";
const EXPORT_IDB_STORE = "files";

function openExportDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(EXPORT_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(EXPORT_IDB_STORE)) {
        db.createObjectStore(EXPORT_IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

async function idbPutExport(id, value) {
  const db = await openExportDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(EXPORT_IDB_STORE, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("IndexedDB write failed"));
      tx.objectStore(EXPORT_IDB_STORE).put(value, id);
    });
  } finally {
    db.close();
  }
  return id;
}

async function idbGetExport(id) {
  const db = await openExportDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(EXPORT_IDB_STORE, "readonly");
      const req = tx.objectStore(EXPORT_IDB_STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error("IndexedDB read failed"));
    });
  } finally {
    db.close();
  }
}

async function idbDeleteExport(id) {
  const db = await openExportDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(EXPORT_IDB_STORE, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("IndexedDB delete failed"));
      tx.objectStore(EXPORT_IDB_STORE).delete(id);
    });
  } finally {
    db.close();
  }
}

/** Download a prepared export from IDB (must run in a page with DOM, not the SW). */
async function downloadExportFromIdb(exportId) {
  const data = await idbGetExport(exportId);
  if (!data || data.content == null) {
    throw new Error("Export payload missing from storage");
  }
  const blob = new Blob([data.content], {
    type: data.mime || "application/octet-stream",
  });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = data.filename || "devtools-mcp-export";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    try {
      await idbDeleteExport(exportId);
    } catch {
      // ignore cleanup errors
    }
  }
  return {
    filename: data.filename,
    entryCount: data.entryCount,
    bytes: typeof data.content === "string" ? data.content.length : data.content?.byteLength,
  };
}
