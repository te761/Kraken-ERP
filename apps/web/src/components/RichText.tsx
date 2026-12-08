/**
 * Formatierter Text (Feldtyp „html“): Editor TipTap (MIT) mit kleiner Werkzeugleiste – Überschriften, fett/kursiv,
 * Listen, Tabelle, Link. Gespeichert wird HTML; der Server bereinigt es. Anzeige ohne Editor über RichView.
 */
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Bold, Heading2, Heading3, Italic, List, ListOrdered, Minus, Quote, Redo2, Table as TableIcon, Undo2 } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import { sanitizeHtml } from './safeHtml';

export function RichText({ id, value, onChange }: { id?: string; value: string; onChange: (html: string) => void }) {
  const editor = useEditor({
    extensions: [StarterKit.configure({ link: { openOnClick: false, autolink: true } }), Table.configure({ resizable: false }), TableRow, TableHeader, TableCell],
    content: value || '',
    onUpdate: ({ editor: e }) => onChange(e.isEmpty ? '' : e.getHTML()),
    editorProps: { attributes: { class: 'rich-body', ...(id ? { id } : {}), 'aria-multiline': 'true', role: 'textbox' } },
  });
  // Wert von außen (z. B. Verwerfen) übernehmen
  useEffect(() => {
    if (editor && value !== editor.getHTML() && !(value === '' && editor.isEmpty)) editor.commands.setContent(value || '', { emitUpdate: false });
  }, [editor, value]);
  if (!editor) return null;
  const btn = (label: string, Icon: typeof Bold, run: () => void, active = false) => (
    <button type="button" className={`rich-btn${active ? ' on' : ''}`} title={label} aria-label={label} aria-pressed={active} onClick={run}>
      <Icon size={16} aria-hidden />
    </button>
  );
  const c = () => editor.chain().focus();
  return (
    <div className="rich">
      <div className="rich-bar" role="toolbar" aria-label="Formatierung">
        {btn('Überschrift', Heading2, () => c().toggleHeading({ level: 2 }).run(), editor.isActive('heading', { level: 2 }))}
        {btn('Zwischenüberschrift', Heading3, () => c().toggleHeading({ level: 3 }).run(), editor.isActive('heading', { level: 3 }))}
        {btn('Fett', Bold, () => c().toggleBold().run(), editor.isActive('bold'))}
        {btn('Kursiv', Italic, () => c().toggleItalic().run(), editor.isActive('italic'))}
        {btn('Aufzählung', List, () => c().toggleBulletList().run(), editor.isActive('bulletList'))}
        {btn('Nummerierte Liste', ListOrdered, () => c().toggleOrderedList().run(), editor.isActive('orderedList'))}
        {btn('Hinweis (eingerückt)', Quote, () => c().toggleBlockquote().run(), editor.isActive('blockquote'))}
        {btn('Tabelle einfügen', TableIcon, () => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run())}
        {btn('Trennlinie', Minus, () => c().setHorizontalRule().run())}
        <span className="rich-gap" />
        {btn('Rückgängig', Undo2, () => c().undo().run())}
        {btn('Wiederholen', Redo2, () => c().redo().run())}
      </div>
      <EditorContent editor={editor} />
    </div>
  );
}

/** Anzeige (HTML kommt bereinigt vom Server) */
export function RichView({ html }: { html: string | null | undefined }) {
  // zweite Bereinigung beim Anzeigen (siehe safeHtml.ts)
  const safe = useMemo(() => (html ? sanitizeHtml(html) : ''), [html]);
  if (!html) return <span className="ro">—</span>;
  return <div className="rich-body ro-rich" dangerouslySetInnerHTML={{ __html: safe }} />;
}
