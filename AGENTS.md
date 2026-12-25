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

- כל 609 הסוגיות עברו ביקורת מילולית מול Sefaria (הסברים + תפקידים role/roleCue)
- הסימון `audited-note` מוצג גלובלית — אין רשימת audited per-sugya
- איזון תשובות: idChoices ~50%, regular ~33% לפי אורך תצוגה (cleanChoiceText מסיר `(אין בסיס...)`)
- מונחי-משפט ב-wordBank: הקוד מעדיף מונחים ≤5 מילים למשחקים (`openStation`)
