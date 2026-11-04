import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Kamera-Scanner: nutzt den eingebauten BarcodeDetector des Browsers (Chrome/Android), sonst den Nachbau
 * „barcode-detector“ (MIT) mit ZXing-C++ als WebAssembly (zxing-wasm, MIT). Die .wasm-Datei liefern wir selbst aus –
 * kein Nachladen von fremden Servern. Wird erst geladen, wenn jemand die Kamera einschaltet.
 */
const FORMATS = ['qr_code', 'ean_13', 'ean_8', 'code_128', 'code_39', 'data_matrix', 'upc_a'] as const;

interface Detector {
  detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}

async function createDetector(): Promise<Detector> {
  const native = (globalThis as { BarcodeDetector?: { new (o: { formats: string[] }): Detector; getSupportedFormats(): Promise<string[]> } }).BarcodeDetector;
  if (native) {
    const supported = await native.getSupportedFormats().catch(() => [] as string[]);
    if (supported.includes('qr_code')) return new native({ formats: FORMATS.filter((f) => supported.includes(f)) });
  }
  const [{ BarcodeDetector, setZXingModuleOverrides }, { default: wasmUrl }] = await Promise.all([
    import('barcode-detector/ponyfill'),
    import('zxing-wasm/reader/zxing_reader.wasm?url'),
  ]);
  setZXingModuleOverrides({ locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) });
  return new BarcodeDetector({ formats: [...FORMATS] });
}

export type CameraState = 'off' | 'starting' | 'on' | 'error';

/** Kamera an/aus; ruft onCode für jeden erkannten Code auf (derselbe Code frühestens nach 2,5 s erneut). */
export function useCameraScanner(onCode: (code: string) => void) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<CameraState>('off');
  const [error, setError] = useState<string | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const last = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  const handler = useRef(onCode);
  handler.current = onCode;

  const stop = useCallback(() => {
    window.clearTimeout(timer.current);
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setState('off');
  }, []);

  const start = useCallback(async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setState('error');
      setError(window.isSecureContext ? 'Dieser Browser gibt die Kamera nicht frei.' : 'Die Kamera geht nur über eine sichere Verbindung (https).');
      return;
    }
    setState('starting');
    try {
      const [s, detector] = await Promise.all([
        navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false }),
        createDetector(),
      ]);
      stream.current = s;
      const video = videoRef.current!;
      video.srcObject = s;
      await video.play();
      setState('on');
      const tick = async () => {
        if (!stream.current) return;
        try {
          if (video.readyState >= 2) {
            const found = await detector.detect(video);
            const code = found[0]?.rawValue?.trim();
            const now = Date.now();
            if (code && (code !== last.current.code || now - last.current.at > 2500)) {
              last.current = { code, at: now };
              navigator.vibrate?.(40);
              handler.current(code);
            }
          }
        } catch {
          /* einzelnes Bild nicht lesbar – weiter */
        }
        timer.current = window.setTimeout(tick, 180);
      };
      void tick();
    } catch (e) {
      stream.current?.getTracks().forEach((t) => t.stop());
      stream.current = null;
      setState('error');
      const name = (e as { name?: string }).name;
      setError(
        name === 'NotAllowedError'
          ? 'Kamera nicht erlaubt – bitte in den Browser-Einstellungen freigeben oder den Code eintippen.'
          : name === 'NotFoundError'
            ? 'Keine Kamera gefunden – Code eintippen oder Handscanner verwenden.'
            : `Kamera nicht verfügbar: ${(e as Error).message}`,
      );
    }
  }, []);

  useEffect(() => stop, [stop]);
  return { videoRef, state, error, start, stop };
}
