import SignaturePad from 'signature_pad';
import { useEffect, useRef } from 'react';

/** Unterschriftenfeld (signature_pad, MIT) – mit Finger, Stift oder Maus. Liefert ein PNG als Data-URL. */
export function SignatureInput({ id, onChange }: { id: string; onChange: (v: string | null) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pad = useRef<SignaturePad | null>(null);

  useEffect(() => {
    const c = canvas.current!;
    const resize = () => {
      // scharf auf hochauflösenden Displays; Inhalt geht beim Größenwechsel verloren
      const ratio = Math.max(window.devicePixelRatio || 1, 1);
      c.width = c.offsetWidth * ratio;
      c.height = c.offsetHeight * ratio;
      c.getContext('2d')!.scale(ratio, ratio);
      pad.current?.clear();
      onChange(null);
    };
    pad.current = new SignaturePad(c, { penColor: '#10264a', backgroundColor: 'rgb(255,255,255)', minWidth: 0.8, maxWidth: 2.4 });
    pad.current.addEventListener('endStroke', () => onChange(pad.current!.isEmpty() ? null : pad.current!.toDataURL('image/png')));
    // Größe erst messen, wenn das Feld sichtbar ist (im Dialog ist es beim Einhängen noch 0 px breit),
    // und neu messen, wenn sich die Breite ändert (Drehen des Handys)
    let lastWidth = 0;
    const observer = new ResizeObserver(() => {
      if (c.offsetWidth && c.offsetWidth !== lastWidth) {
        lastWidth = c.offsetWidth;
        resize();
      }
    });
    observer.observe(c);
    return () => {
      observer.disconnect();
      pad.current?.off();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="sig">
      <canvas id={id} ref={canvas} className="sig-canvas" aria-label="Unterschriftenfeld" />
      <div className="sig-foot">
        <span className="muted">Hier unterschreiben</span>
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            pad.current?.clear();
            onChange(null);
          }}
        >
          Löschen
        </button>
      </div>
    </div>
  );
}
