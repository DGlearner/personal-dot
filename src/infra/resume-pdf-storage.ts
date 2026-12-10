import type { Store } from "./db.js";

export function resumePdfStorage(store: Store) {
  store.db.exec("CREATE TABLE IF NOT EXISTS resume_pdf_files (id TEXT PRIMARY KEY, pdf BLOB NOT NULL)");
  const insert = store.db.prepare("INSERT INTO resume_pdf_files (id, pdf) VALUES (?, ?)");
  const insertIgnore = store.db.prepare("INSERT OR IGNORE INTO resume_pdf_files (id, pdf) VALUES (?, ?)");
  const lookup = store.db.prepare("SELECT pdf FROM resume_pdf_files WHERE id = ?");
  const remove = store.db.prepare("DELETE FROM resume_pdf_files WHERE id = ?");
  const removeLegacy = store.db.prepare("DELETE FROM records WHERE kind = 'workspace_resume_pdf_file' AND id = ?");
  return {
    save(id: string, bytes: Buffer) {
      insert.run(id, bytes);
    },
    download(id: string) {
      const row = lookup.get(id);
      if (row?.pdf instanceof Uint8Array)
        return Buffer.from(row.pdf.buffer, row.pdf.byteOffset, row.pdf.byteLength);
      const { pdfBase64 } = store.require<{ pdfBase64: string }>("workspace_resume_pdf_file", id);
      const bytes = Buffer.from(pdfBase64, "base64");
      try {
        store.transaction(() => {
          insertIgnore.run(id, bytes);
          removeLegacy.run(id);
        });
      } catch {
        // An archive remains downloadable from its legacy copy if migration cannot commit.
      }
      return bytes;
    },
    delete(id: string) {
      store.transaction(() => {
        remove.run(id);
        removeLegacy.run(id);
      });
    },
  };
}
