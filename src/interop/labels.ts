import { traditionalChinese } from '../markdown/language';

/** Labels in the exported document, independent of the language of the editor UI. */
type Labels = [contents: string, notes: string, note: string, back: string, pageBreak: string];
const en: Labels = ['Contents', 'Notes', 'Note', 'Back to reference', 'Page break'];
const labels: Record<string, Labels> = {
  es: ['Índice', 'Notas', 'Nota', 'Volver a la referencia', 'Salto de página'],
  ca: ['Índex', 'Notes', 'Nota', 'Torna a la referència', 'Salt de pàgina'],
  eu: ['Aurkibidea', 'Oharrak', 'Oharra', 'Itzuli erreferentziara', 'Orrialde-jauzia'],
  gl: ['Índice', 'Notas', 'Nota', 'Volver á referencia', 'Salto de páxina'],
  fr: ['Table des matières', 'Notes', 'Note', 'Retour à la référence', 'Saut de page'],
  de: ['Inhaltsverzeichnis', 'Anmerkungen', 'Anmerkung', 'Zurück zum Verweis', 'Seitenumbruch'],
  it: ['Indice', 'Note', 'Nota', 'Torna al riferimento', 'Interruzione di pagina'],
  pt: ['Sumário', 'Notas', 'Nota', 'Voltar à referência', 'Quebra de página'],
  ru: ['Содержание', 'Примечания', 'Примечание', 'Вернуться к ссылке', 'Разрыв страницы'],
  uk: ['Зміст', 'Примітки', 'Примітка', 'Повернутися до посилання', 'Розрив сторінки'],
  ar: ['المحتويات', 'الحواشي', 'حاشية', 'العودة إلى المرجع', 'فاصل صفحات'],
  he: ['תוכן עניינים', 'הערות', 'הערה', 'חזרה להפניה', 'מעבר עמוד'],
  hi: ['अनुक्रम', 'टिप्पणियाँ', 'टिप्पणी', 'संदर्भ पर वापस जाएँ', 'पृष्ठ विराम'],
  bn: ['সূচীপত্র', 'টীকা', 'টীকা', 'উল্লেখে ফিরে যান', 'পৃষ্ঠা বিরতি'],
  th: ['สารบัญ', 'เชิงอรรถ', 'เชิงอรรถ', 'กลับไปยังการอ้างอิง', 'ตัวแบ่งหน้า'],
  ja: ['目次', '注釈', '注', '参照元に戻る', '改ページ'],
  ko: ['차례', '주석', '주', '참조로 돌아가기', '페이지 나누기'],
  zh: ['目录', '注释', '注', '返回引用', '分页符'],
  Hant: ['目錄', '註釋', '註', '返回引用', '分頁符號'],
  el: ['Περιεχόμενα', 'Σημειώσεις', 'Σημείωση', 'Επιστροφή στην παραπομπή', 'Αλλαγή σελίδας'],
  tr: ['İçindekiler', 'Notlar', 'Not', 'Başvuruya dön', 'Sayfa sonu'],
  pl: ['Spis treści', 'Przypisy', 'Przypis', 'Powrót do odsyłacza', 'Podział strony'],
  nl: ['Inhoudsopgave', 'Noten', 'Noot', 'Terug naar verwijzing', 'Pagina-einde'],
};

export function documentLabels(language = '') {
  const key = traditionalChinese(language) ? 'Hant' : language.split('-')[0]!;
  const [contents, notes, note, back, pageBreak] = Object.hasOwn(labels, key) ? labels[key]! : en;
  return { contents, notes, note, back, pageBreak };
}

/** Suppress a generated heading only directly above a semantic PDF table of contents. */
const titles = new Set([en[0], 'Table of contents', ...Object.values(labels).map(([toc]) => toc),
  'فهرست', 'Innehåll', 'Indhold', 'Sisällys', 'Innhold', 'Obsah', 'Cuprins', 'Sadržaj', 'Kazalo',
  'Tartalomjegyzék', 'Mục lục', 'Sisukord', 'Efnisyfirlit', 'Daftar Isi',
].map(fold));

function fold(title: string): string {
  return title.normalize('NFC').replace(/[\s\u200e\u200f\u202a-\u202e]/g, '').toLowerCase();
}

export const contentsTitle = (title: string) => titles.has(fold(title));
