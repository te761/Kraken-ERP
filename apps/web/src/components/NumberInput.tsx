import { InputHTMLAttributes, useLayoutEffect, useRef, useState } from 'react';
import { parseNumber, showNumber } from '../number';

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  /** technisch („1234.50“) oder, solange ungültig, wie getippt */
  value: unknown;
  /** so viele Nachkommastellen stehen mindestens da */
  minDigits?: number;
  /** Tausenderpunkte in der Anzeige */
  grouping?: boolean;
  onChange: (value: string) => void;
}

/**
 * Zahlenfeld mit deutscher Schreibweise. Beim Tippen bleibt der Text, wie er ist;
 * beim Verlassen steht da, was gelesen wurde („1500“ → „1.500,00“).
 */
export function NumberInput({ value, minDigits = 2, grouping = true, onChange, onFocus, onBlur, ...rest }: Props) {
  const [text, setText] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const selectAll = useRef(false);
  // Mit Tab hinein ist alles markiert; das muss so bleiben, wenn die Tausenderpunkte verschwinden – sonst hängt Getipptes hinten an
  useLayoutEffect(() => {
    if (selectAll.current) input.current?.select();
    selectAll.current = false;
  });
  const read = (t: string) => parseNumber(t) ?? t.trim();
  const same = (a: string, b: string) => a === b || (a !== '' && b !== '' && Number(a) === Number(b));
  // Wert von außen geändert (gespeichert, verworfen, berechnet): der getippte Text gilt nicht mehr
  const typed = text !== null && same(read(text), String(value ?? ''));
  return (
    <input
      ref={input}
      inputMode="decimal"
      autoComplete="off"
      {...rest}
      value={typed ? text : showNumber(value, minDigits, grouping && text === null)}
      onFocus={(e) => {
        // ohne Tausenderpunkte lässt es sich leichter ändern
        const el = e.currentTarget;
        selectAll.current = el.value !== '' && el.selectionStart === 0 && el.selectionEnd === el.value.length;
        setText(showNumber(value, minDigits, false));
        onFocus?.(e);
      }}
      onChange={(e) => {
        setText(e.target.value);
        onChange(read(e.target.value));
      }}
      onBlur={(e) => {
        setText(null);
        onBlur?.(e);
      }}
    />
  );
}
