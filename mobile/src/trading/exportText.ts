import { Platform, Share } from 'react-native';

/**
 * Phase 11: hands a text file (the journal CSV) to the user. Website: a download. Android: the system
 * share sheet (save to Files, send to a spreadsheet app or a messenger) — the CSV goes as text.
 */
export async function exportText(fileName: string, text: string, mime = 'text/csv'): Promise<'downloaded' | 'shared' | 'dismissed'> {
  if (Platform.OS === 'web') {
    const doc = (globalThis as { document?: { createElement(tag: string): { href: string; download: string; click(): void; remove(): void }; body: { appendChild(el: unknown): void } } }).document;
    // fetch().text() drops the UTF-8 BOM; spreadsheets need it to read Cyrillic, so it is put back.
    const body = text.startsWith('\uFEFF') ? text : `\uFEFF${text}`;
    const url = URL.createObjectURL(new Blob([body], { type: `${mime};charset=utf-8` }));
    if (doc !== undefined) {
      const a = doc.createElement('a');
      a.href = url;
      a.download = fileName;
      doc.body.appendChild(a);
      a.click();
      a.remove();
    }
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return 'downloaded';
  }
  const result = await Share.share({ title: fileName, message: text.replace(/^\uFEFF/, '') });
  return result.action === Share.dismissedAction ? 'dismissed' : 'shared';
}
