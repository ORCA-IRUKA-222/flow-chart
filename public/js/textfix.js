// 文字認識の結果を整える（DOM に依存しないので Node のテストからも使える）
//
// 1) 見た目がそっくりなカタカナ・漢字・ひらがなを、前後の文字から判断して直す
//    例: 入カ → 入力、工ラー → エラー、メ一ル → メール、人ロ → 人口
// 2) 認識の候補の中から、よく使う言葉・前に直した言葉に合うものを選ぶ

const isKanji = (c) => /[㐀-䶿一-鿿々]/.test(c);
const isKatakana = (c) => /[ァ-ヺー-ヿｦ-ﾟ]/.test(c);
const isHiragana = (c) => /[ぁ-ゖ]/.test(c);

// [カタカナ, 漢字]
const KANA_KANJI = [
  ['カ', '力'],
  ['ロ', '口'],
  ['エ', '工'],
  ['ニ', '二'],
  ['タ', '夕'],
  ['ト', '卜'],
  ['ハ', '八'],
  ['ー', '一'],
  ['オ', '才'],
  ['チ', '千'],
  ['セ', '世'],
  ['ヒ', '匕'],
  ['ム', '厶'],
];
const toKanji = new Map(KANA_KANJI);
const toKana = new Map(KANA_KANJI.map(([k, j]) => [j, k]));
// [ひらがな, カタカナ]
const HIRA_KATA = [
  ['へ', 'ヘ'],
  ['べ', 'ベ'],
  ['ぺ', 'ペ'],
  ['り', 'リ'],
];
const toKata = new Map(HIRA_KATA);
const toHira = new Map(HIRA_KATA.map(([h, k]) => [k, h]));

/** 前後の文字の種類（見分けにくい文字は飛ばして判断する） */
function neighborKinds(chars, i) {
  const kinds = [];
  for (const dir of [-1, 1]) {
    for (let j = i + dir; j >= 0 && j < chars.length; j += dir) {
      const c = chars[j];
      if (toKanji.has(c) || toKana.has(c) || toKata.has(c) || toHira.has(c)) continue;
      if (isKanji(c)) kinds.push('kanji');
      else if (isKatakana(c)) kinds.push('kata');
      else if (isHiragana(c)) kinds.push('hira');
      break;
    }
  }
  return kinds;
}

// 英字の隣で読み違えやすいカタカナ（例: PV が Pレ になる）
const TO_LATIN = new Map([
  ['レ', 'V'],
  ['ロ', 'O'],
]);
const isLatin = (c) => /[A-Za-z]/.test(c || '');

export function fixLookalikes(text) {
  if (!text) return text;
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    // 前か後ろが英字で、もう片方がカタカナでなければ英字にする（大文字・小文字は隣に合わせる）
    if (TO_LATIN.has(c)) {
      const prev = chars[i - 1];
      const next = chars[i + 1];
      const latinNeighbor = isLatin(prev) ? prev : isLatin(next) ? next : null;
      if (latinNeighbor && !(isKatakana(prev || '') && prev !== 'ー') && !isKatakana(next || '')) {
        const L = TO_LATIN.get(c);
        chars[i] = latinNeighbor === latinNeighbor.toLowerCase() ? L.toLowerCase() : L;
        continue;
      }
    }
    const kinds = neighborKinds(chars, i);
    if (!kinds.length) continue;
    const has = (k) => kinds.includes(k);
    if (toKanji.has(c) && has('kanji') && !has('kata')) {
      // 「ー」は、前がカタカナでなければ長音にならないので「一」にする（例: 第ー → 第一）
      chars[i] = toKanji.get(c);
    } else if (toKana.has(c) && has('kata') && !has('kanji')) {
      chars[i] = toKana.get(c);
    } else if (toKata.has(c) && has('kata') && !has('hira')) {
      chars[i] = toKata.get(c);
    } else if (toHira.has(c) && has('hira') && !has('kata')) {
      chars[i] = toHira.get(c);
    }
  }
  return chars.join('');
}

/**
 * 候補から1つ選ぶ。
 * @param cands        認識の候補（よさそうな順）
 * @param vocab        よく使う言葉の集合（ボード内の文字や、前に直した結果）
 * @param corrections  前に直した内容 { 認識結果: 直した文字 }
 * @returns { text, candidates }  candidates は選んだものを先頭にした、重複のない一覧
 */
export function chooseCandidate(cands, { vocab = new Set(), corrections = {}, weakness = null, cost = null, raw = false } = {}) {
  const google = (cands || []).filter(Boolean);
  // 補正を使わない設定: Google の結果をそのまま使う
  if (raw) return { text: google[0] || null, candidates: [...new Set(google)] };
  // 文字認識の1位は、行の最後の字を落とすことがある（例: 1位「…保護」、ほかの候補「…保護者に」）。
  // 候補の半分以上が1位より長く、1位の続きになっている候補があれば、1位は途中で切れているとみなし、
  // 続きの候補のうち最も長いもの（同じ長さなら辞書に当てはまらない字が少ないもの → 順位が上のもの）を使う
  const ordered = [...google];
  const top = google[0];
  if (top) {
    const len = (c) => [...c].length;
    const longer = google.filter((c) => len(c) > len(top));
    const ext = longer.filter((c) => c.startsWith(top));
    if (longer.length * 2 > google.length && ext.length) {
      const L = Math.max(...ext.map(len));
      let pick = null;
      let pickW = Infinity;
      let pickC = Infinity;
      for (const c of ext.filter((x) => len(x) === L)) {
        const w = weakness ? weakness(c) : 0;
        const k = cost ? cost(c) : 0;
        if (w < pickW || (w === pickW && k < pickC)) {
          pickW = w;
          pickC = k;
          pick = c;
        }
      }
      ordered.splice(ordered.indexOf(pick), 1);
      ordered.unshift(pick);
    }
  }
  const list = [];
  for (const c of ordered) {
    for (const v of [fixLookalikes(c), c]) if (!list.includes(v)) list.push(v);
  }
  if (!list.length) return { text: null, candidates: [] };
  // 前に同じ読み間違いを直していれば、それを使う
  for (const c of list.slice(0, 3)) {
    const fixed = corrections[c];
    if (fixed) return { text: fixed, candidates: [fixed, ...list.filter((x) => x !== fixed)] };
  }
  // 基本は文字認識の1位（Google の認識にも日本語の知識が入っているので、むやみに差し替えない）。
  // 字数が同じ候補のうち、次のときだけ差し替える:
  //  - よく使う言葉（ボードの文字・覚えた言葉）とそのまま一致する
  //  - 1位には辞書に当てはまらない字が2つ以上あり、別の候補ならそれが2つ以上減る（例: 明目の会議 → 明日の会議）
  const len0 = [...list[0]].length;
  const same = list.filter((c) => [...c].length === len0);
  let text = list[0];
  if (!vocab.has(text)) {
    const known = same.find((c) => vocab.has(c));
    if (known) text = known;
    else if (weakness) {
      const w0 = weakness(text);
      if (w0 >= 2) {
        let bestW = w0;
        for (const c of same) {
          const w = weakness(c);
          if (w <= w0 - 2 && w < bestW) {
            bestW = w;
            text = c;
          }
        }
      }
    }
  }
  return { text, candidates: [text, ...list.filter((x) => x !== text)] };
}

/** 文字列から「よく使う言葉」に入れる単語を取り出す（行ごと・文全体） */
export function wordsOf(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (t.length >= 2 && t.length <= 40) out.push(t);
  }
  return out;
}

/**
 * 検索用に文字をそろえる: 全角・半角（NFKC）、大文字・小文字、カタカナ・ひらがな、空白・改行の違いをなくす
 */
export function normalizeForSearch(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/\s+/g, '');
}

/** text に query が含まれていれば、その位置（そろえた文字での位置）。なければ -1 */
export function searchIndex(text, query) {
  const q = normalizeForSearch(query);
  if (!q) return -1;
  return normalizeForSearch(text).indexOf(q);
}
