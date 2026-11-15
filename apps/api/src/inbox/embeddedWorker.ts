/** Einstieg des Threads zu embedded.ts: bekommt das PDF, antwortet mit der Rechnungs-XML (oder null). */
import { parentPort, workerData } from 'node:worker_threads';
import { findEmbeddedInvoiceXml } from './embedded';

findEmbeddedInvoiceXml(Buffer.from((workerData as { pdf: Uint8Array }).pdf)).then(
  (xml) => parentPort!.postMessage({ ok: true, xml }),
  (e: unknown) => parentPort!.postMessage({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) }),
);
