import { readFileSync } from 'node:fs';

// Supply the same fonts even on Linux hosts without script coverage. Chromium and
// Typst use different cluster maps and content-stream ordering for these words.
const lines = [
  'السلام عليكم. مرحبًا بالعالم 123',
  'القيمة الإجمالية 234.50 يورو',
  'الفاتورة رقم 512 المحلية.',
  'नमस्ते भारत 12345',
  'বাংলা ভাষা',
  'กรุงเทพมหานคร สวัสดี',
];

export const expectedText = ['# Review', ...lines].join('\n\n');

export function scriptPage() {
  const fonts = ['NotoNaskhArabic', 'NotoSansDevanagari', 'NotoSansBengali', 'NotoSansThai'];
  const styles = fonts.map((font, i) => {
    const bytes = readFileSync('public/fonts/' + font + '-Regular.ttf').toString('base64');
    return `@font-face{font-family:"Sample${i}";src:url(data:font/ttf;base64,${bytes})}`;
  }).join('\n');
  return `<!doctype html><meta charset=utf-8><style>${styles}
    p{font-size:21px;font-family:Sample0,Sample1,Sample2,Sample3,serif} *{margin-inline:32px}
    </style><h1>Review</h1>${lines.map((line, i) => `<p dir="${i < 3 ? 'rtl' : 'ltr'}">${line}</p>`).join('')}`;
}
