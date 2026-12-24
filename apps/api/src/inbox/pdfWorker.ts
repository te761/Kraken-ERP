/** Einstieg des Threads zu pdf.ts: bekommt PDF und Aufgabe, antwortet mit Text bzw. Seitenbildern. */
import { parentPort, workerData } from 'node:worker_threads';
import { limitPdfiumMemory, PdfJob, runPdfJob } from './pdf';

limitPdfiumMemory();
runPdfJob(workerData as PdfJob).then(
  (result) => parentPort!.postMessage({ ok: true, result }),
  (e: unknown) => parentPort!.postMessage({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) }),
);
