export const speechRates = {slow: 0.7, normal: 1, fast: 1.2};

const readings = new Map([
  ['אמר', ['אָמַר', 'a-mar']],
  ['הכא', ['הָכָא', 'ha-kha']],
  ['התם', ['הָתָם', 'ha-tam']],
  ['הכי', ['הָכִי', 'ha-khi']],
  ['איכא', ['אִיכָּא', 'i-ka']],
  ['לית', ['לֵית', 'leyt']],
  ['מאי', ['מַאי', 'mai']],
  ['גופא', ['גּוּפָא', 'gu-fa']],
  ['תא שמע', ['תָּא שְׁמַע', 'ta shma']],
  ['תנן', ['תְּנַן', 'tnan']],
  ['תניא', ['תַּנְיָא', 'tan-ya']],
  ['מיתיבי', ['מֵיתִיבִי', 'mey-ti-vi']],
  ['תיקו', ['תֵּיקוּ', 'tey-ku']],
  ['למה ליה', ['לְמָה לֵיהּ', 'le-ma ley']],
  ['איבעיא להו', ['אִיבַּעְיָא לְהוּ', 'i-ba-ya le-hu']],
  ['איבעית אימא', ['אִיבָּעֵית אֵימָא', 'i-ba-eyt ey-ma']],
  ['קא משמע לן', ['קָא מַשְׁמַע לַן', 'ka mash-ma lan']],
  ['מאי נפקא מינה', ['מַאי נַפְקָא מִינָּהּ', 'mai naf-ka mi-na']],
]);

const termKey = term => term.replace(/[\u0591-\u05BD\u05BF\u05C1-\u05C2\u05C4-\u05C5\u05C7]/g, '')
  .replace(/[.,!?;:״׳"']/g, '').replace(/\s+/g, ' ').trim();

export function aramaicReading(term) {
  return readings.get(termKey(term)) || null;
}

export function speechText(text, isTerm = false) {
  const clean = text.normalize('NFC').replace(/[\u0591-\u05AF\u05BD]/g, '')
    .replace(/[־–—]/g, ' ').replace(/\s+/g, ' ').trim();
  if (isTerm && !/[\u05B0-\u05BC]/.test(clean)) {
    return aramaicReading(clean)?.[0].normalize('NFC') || clean;
  }
  return clean;
}

export function plainSpeech(text) {
  return text.replace(/[\u05B0-\u05BC\u05BF\u05C1-\u05C2\u05C4-\u05C5\u05C7]/g, '');
}

export function speechChunks(text, limit = 125) {
  const chunks = [];
  let current = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (current && current.length + 1 + word.length > limit) {
      chunks.push(current);
      current = '';
    }
    current += (current ? ' ' : '') + word;
    if (current.length >= 48 && /[.!?;:]$/.test(word)) {
      chunks.push(current);
      current = '';
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export function studyTarget(units, progress, saved) {
  const unlocked = (unit, index) => !unit.locked && (index === 0 ||
    (!units[index - 1].locked && !!progress[units[index - 1].id]?.mastered));
  const savedUnit = saved && units.find((unit, i) => unit.id === saved.id && unlocked(unit, i));
  if (savedUnit) return {unit: savedUnit, saved};
  const unit = units.find((unit, i) => unlocked(unit, i) && !progress[unit.id]?.mastered);
  return unit ? {unit, saved: null} : null;
}
