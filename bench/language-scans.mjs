import assert from 'node:assert/strict';
import { GlobalFonts, createCanvas } from '@napi-rs/canvas';
import { photoPage } from './document-fixtures.mjs';

export const samples = {
  cat: ['Mercat de Barcelona', 'Cafè amb llet i pa amb tomàquet', 'Dimarts al matí'],
  eus: ['Gasteizko azoka', 'Sagar gorriak eta laranja gozoak', 'Asteazken goizean'],
  glg: ['Mercado de Santiago', 'Mazás e laranxas frescas', 'O mércores pola mañá'],
  por: ['Mercado de Lisboa', 'Café com pão e queijo', 'Quarta-feira de manhã'],
  fra: ['Marché de Paris', 'Café et pain frais à la boulangerie', 'Mercredi matin à dix heures'],
  deu: ['Markt in München', 'Frische Äpfel und Orangen', 'Mittwoch um zehn Uhr'],
  ita: ['Mercato di Roma', 'Caffè e pane fresco', 'Mercoledì alle dieci'],
  rus: ['Городской рынок', 'Свежие яблоки и апельсины', 'В среду утром'],
  hin: ['दिल्ली का बाजार', 'ताजे फल और सब्जियां', 'बुधवार की सुबह'],
  ara: ['سوق المدينة', 'التفاح والبرتقال الطازج', 'صباح يوم الأربعاء'],
  chi_sim: ['城市市场', '新鲜的苹果和橙子', '星期三上午十点'],
  jpn: ['東京の市場', '新鮮なりんごとみかん', '水曜日の午前十時'],
  kor: ['서울 시장', '신선한 사과와 오렌지', '수요일 오전 열 시'],
  'eng+spa': ['Village market', 'Café, piñas y manzanas', 'Wednesday morning at ten'],
};

const faces = {
  hin: 'public/fonts/NotoSansDevanagari-Regular.ttf',
  ara: 'public/fonts/NotoNaskhArabic-Regular.ttf',
  chi_sim: 'node_modules/@betteroffice/fonts-cjk/assets/NotoSansSC-Regular.otf',
  jpn: 'node_modules/@betteroffice/fonts-cjk/assets/NotoSansJP-Regular.otf',
  kor: 'node_modules/@betteroffice/fonts-cjk/assets/NotoSansKR-Regular.otf',
};

export function scanIn(language) {
  const name = faces[language] ? 'Sample-' + language : 'Liberation Sans';
  if (faces[language] && !GlobalFonts.registerFromPath(faces[language], name)) throw new Error('Missing font for ' + language);
  const c = createCanvas(1200, 1500);
  const ctx = c.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.fillStyle = 'black';
  if (language === 'ara') { ctx.direction = 'rtl'; ctx.textAlign = 'right'; }
  for (const [i, line] of samples[language].entries()) {
    ctx.font = (i ? 44 : 60) + 'px "' + name + '", sans-serif';
    ctx.fillText(line, language === 'ara' ? 1060 : 90, 165 + i * 95);
  }
  return photoPage(c.toBuffer('image/jpeg', 92));
}

/** Ignore line grouping, inferred heading marks, case and discretionary joiners. Retain accents and word spaces. */
export async function checkLanguageScans({ recognize, ok }) {
  const normalize = (text) => text.normalize('NFC').replace(/^#+ /gm, '').replace(/[\u200c\u200d]/g, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  for (const [id, lines] of Object.entries(samples)) {
    const text = await recognize(id.replace('+', '_'), id, scanIn(id));
    assert.equal(normalize(text), normalize(lines.join(' ')), id);
    ok('recognized ' + id);
  }
}
