# לימוד הגמרא — Bava Metzia PWA

אפליקציית PWA בעברית ללימוד מסכת בבא מציעא — 609 סוגיות מודרכות, מילון ארמי,
משחקי זיכרון, וסנכרון ענן (Firebase). ללא build step — HTML/JS/CSS סטטי בלבד.

## מבנה

- `index.html` — כל המסכים (SPA, אלמנטי `<section class="page">`)
- `app.mjs` — כל הלוגיקה (~6000 שורות, ES module)
- `styles.css` — עיצוב RTL, משתני CSS (`--ink`, `--gold`)
- `cloud-sync.mjs` — פיוס מפתחות מול Firestore
- `study-tools.mjs` — דיבור (TTS), יעדי לימוד
- `content/catalog.mjs` — מערכת הפרקים + מונחי המילון (קובץ מחולל — אל תערוך ידנית)
- `content/*.json` — 10 פרקים + `aramaic.json` (מילון)
- `sw.js` — Service Worker; `manifest.json`, `icons/`, `fonts/`
- `tests/*.test.mjs` — טסטים של `node --test`

## פורמט content/*.json

```json
{
  "sugyas": {"<id>": {"title","source","source<NN>"(e.g. source35b),"steps":[{
    "text","role","roleCue","roleLabel","explain","question",
    "choices":[{"text","isCorrect"}] / "idChoices":[{"label","explain","correct"}],
    "wordBank":[{"term","meaning"}],"rashi":{...}
  }],"summary","modernLink","idExplain"}}
}
```

מלכודות:
- `hamafkid.json` משתמש במפתח `source35b` (לא `source`); ids הם `sugya1..sugya81` (בלי prefix)
- שאר הקבצים: ids בפורמט `<prefix>_sugya<N>` (sa_, hz_, em_, sp_, sho_, po_, bv_, mek_)
- שלבים ללא התאמה ל-segment בדף מדולגים בשקט בכלי הביקורת
- `idExplain` = פסק הדין; `summary`/`modernLink` = סיכום + חיבור לימינו

## בדיקות

```
node --test tests/
```

## Service Worker — קריטי!

`sw.js` מטמן את app shell ו-`content/*.json` ב-**cache-first**.
**כל שינוי קוד או תוכן מחייב bump ל-`cacheName`** (`limud-hagemara-v<N>`)
ועדכון `previousCurriculumCache` לגרסה הקודמת — אחרת מכשירים מותקנים
ישארו עם תוכן מעופש לנצח. כל הפרקים מכוסים ב-`invalidatedContent`.

## פריסה

`git push origin main` + `git push origin main:gh-pages` — GitHub Pages משרת את האתר.

## סטטוס תוכן

- סימון ביקורת per-sugya: שדה `"audited": true` על `sugyas[id]` (ליד `id`). כל 609 הסוגיות סומנו כנבדקות (עדכון אחרון 2026-12-27, סבב P6 — 51 האחרונות, כולן ב-`shnayim_ochazin.json`), מול Sefaria/רש״י/שטיינזלץ בסבבי ביקורת בסיוע AI (לא ביקורת רבנית — סקירה רבנית עדיין ממתינה). אין סוגיות שלא נבדקו
- ה-UI מציג לכל סוגיה את מצבה (`setAuditNote` ב-`app.mjs`, גם בכרטיס הסוגיה וגם במפת הסוגיה): "✓ ההסברים בסוגיה זו נבדקו…" או "…עדיין לא נבדקו…"
- לסימון סוגיה כנבדקת: להוסיף `"audited": true` אחרי ה-`id` שלה ב-`content/*.json` רק אחרי בדיקה מילולית מול Sefaria/רש״י, ולעדכן את הקבוע `EXPECTED_AUDITED` (כעת 609) בטסט `audited flags` ב-`tests/content.test.mjs` (ובשורה הזו). בבדיקה לבדוק גם ש-`idCorrect`/`correct` של תיקי בית-דין מצביע על התשובה שתואמת ל-`idExplain`/`verdict`
- איזון תשובות: idChoices ~50%, regular ~33% לפי אורך תצוגה (cleanChoiceText מסיר `(אין בסיס...)`)
- מונחי-משפט ב-wordBank: הקוד מעדיף מונחים ≤5 מילים למשחקים (`openStation`)
