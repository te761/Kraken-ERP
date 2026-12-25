import { useState, useSyncExternalStore } from 'react';

/** wie in styles.css: ab hier stehen die Abschnitte eines Formulars untereinander */
const PHONE = '(max-width: 640px)';
const subscribe = (changed: () => void) => {
  const m = window.matchMedia(PHONE);
  m.addEventListener('change', changed);
  return () => m.removeEventListener('change', changed);
};
export const usePhone = () => useSyncExternalStore(subscribe, () => window.matchMedia(PHONE).matches);

type Choices = Record<string, boolean>;

/**
 * Auf- und zugeklappte Abschnitte eines Formulars. Die eigene Wahl gilt für alle Datensätze des Bereichs und bleibt im Browser;
 * beim Anlegen zählt sie nur, bis gespeichert ist: Dort soll von selbst alles offen sein.
 */
export function useSections(model: string, isNew: boolean) {
  const key = `erp.form.${model}`;
  const [choices, setChoices] = useState<Choices>(() => {
    if (isNew) return {};
    try {
      return JSON.parse(localStorage.getItem(key) ?? '{}') as Choices;
    } catch {
      return {};
    }
  });
  return {
    isOpen: (section: string, standard: boolean) => choices[section] ?? standard,
    set(sections: string[], open: boolean) {
      const next = { ...choices, ...Object.fromEntries(sections.map((s) => [s, open])) };
      setChoices(next);
      if (isNew) return;
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* ohne Speicher gilt die Wahl nur für dieses Formular */
      }
    },
  };
}
