"use client";

import { useState } from "react";
import { X } from "lucide-react";

type StoreOption = { storeCode: string; store: string };
type EditableInvoice = {
  id: string;
  invoiceNumber: string;
  storeCode: string;
  store: string;
  receivedDate: string;
  volumes: number;
  entryDate: string | null;
};
type InvoiceDraft = Omit<EditableInvoice, "id" | "store">;
type Props = {
  invoice: EditableInvoice;
  stores: StoreOption[];
  busy: boolean;
  onClose: () => void;
  onSave: (draft: InvoiceDraft) => Promise<string | null>;
};

export function ReceivingEditDialog({ invoice, stores, busy, onClose, onSave }: Props) {
  const [draft, setDraft] = useState<InvoiceDraft>({
    invoiceNumber: invoice.invoiceNumber,
    storeCode: invoice.storeCode,
    receivedDate: invoice.receivedDate,
    volumes: invoice.volumes,
    entryDate: invoice.entryDate,
  });
  const [error, setError] = useState("");
  const store = stores.find((item) => item.storeCode === draft.storeCode);

  async function submit() {
    setError("");
    const message = await onSave(draft);
    if (message) setError(message);
  }

  return <div className="receiving-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section className="receiving-edit-modal" role="dialog" aria-modal="true" aria-labelledby="receiving-edit-title">
      <header>
        <div><span className="eyebrow">Somente administrador</span><h2 id="receiving-edit-title">Editar nota fiscal</h2><p>Altere os dados da NF. O nome de quem a cadastrou será mantido.</p></div>
        <button type="button" className="receiving-icon-button" aria-label="Fechar" onClick={onClose} disabled={busy}><X size={17} /></button>
      </header>
      <div className="receiving-edit-grid">
        <label>Número da nota<input value={draft.invoiceNumber} onChange={(event) => setDraft((current) => ({ ...current, invoiceNumber: event.target.value }))} /></label>
        <label>Loja<select value={draft.storeCode} onChange={(event) => setDraft((current) => ({ ...current, storeCode: event.target.value }))}>{stores.map((item) => <option key={item.storeCode} value={item.storeCode}>{item.store} ({item.storeCode})</option>)}</select></label>
        <label>Data de recebimento<input type="date" value={draft.receivedDate} onChange={(event) => setDraft((current) => ({ ...current, receivedDate: event.target.value }))} /></label>
        <label>Quantidade de volumes<input type="number" min="0" step="1" value={draft.volumes} onChange={(event) => setDraft((current) => ({ ...current, volumes: Number(event.target.value) }))} /></label>
        <label>Data de entrada<input type="date" value={draft.entryDate || ""} onChange={(event) => setDraft((current) => ({ ...current, entryDate: event.target.value || null }))} /><small>Deixe em branco se não houver confirmação da entrada.</small></label>
        {store && <p className="receiving-edit-store">A NF ficará registrada para <strong>{store.store} ({store.storeCode})</strong>.</p>}
      </div>
      {error && <div className="receiving-notice error" role="alert">{error}</div>}
      <footer><button type="button" className="receiving-refresh" onClick={onClose} disabled={busy}>Cancelar</button><button type="button" className="primary" onClick={() => void submit()} disabled={busy || !draft.invoiceNumber.trim() || !draft.receivedDate || !Number.isInteger(draft.volumes) || draft.volumes < 0}>{busy ? "Salvando…" : "Salvar alterações"}</button></footer>
    </section>
  </div>;
}
