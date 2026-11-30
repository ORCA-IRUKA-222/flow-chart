import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_WORDS, buildWordList, correctLine, editDistance, hiraganaRuns } from '../public/js/dictionary.js';

const words = buildWordList(['在庫引当'], [], BUILTIN_WORDS);

test('違いの数', () => {
  assert.equal(editDistance('承認', '承誌'), 1);
  assert.equal(editDistance('データ', 'デ一タ'), 1);
  assert.equal(editDistance('abc', 'abc'), 0);
});

test('辞書で直す: 行全体が辞書の言葉と少しだけ違う', () => {
  assert.equal(correctLine('承誌', words), '承認');
  assert.equal(correctLine('申講', words), '申請');
  assert.equal(correctLine('在庫引ヨ', words), '在庫引当'); // 登録した言葉
  assert.equal(correctLine('データベ一ス', words), 'データベース');
});

test('辞書で直す: 行の一部が1字だけ違う', () => {
  assert.equal(correctLine('顧客デ一タを登録', words), '顧客データを登録');
  assert.equal(correctLine('パスワ一ドを入力', words), 'パスワードを入力');
  // 「棚却する」は 棚卸する・返却する のどちらとも1字違い → 直さない
  assert.equal(correctLine('在庫を棚却する', words), '在庫を棚却する');
});

test('辞書で直す: 当てはまる言葉が複数なら、ほかの候補を手がかりにする', () => {
  // 「発汗する」は 発行する・発注する・発生する のどれとも1字違い → 手がかりがなければ直さない
  assert.equal(correctLine('請求書を発汗する', words), '請求書を発汗する');
  // ほかの候補に「行」が出ていれば 発行する
  assert.equal(correctLine('請求書を発汗する', words, new Set(words), ['請求書を発行す']), '請求書を発行する');
  assert.equal(correctLine('請求書を発汗する', words, new Set(words), ['請求書を発注する']), '請求書を発注する');
});

test('辞書で直さない: 正しい言葉・違いが大きいもの', () => {
  assert.equal(correctLine('承認', words), '承認');
  assert.equal(correctLine('猫', words), '猫');
  assert.equal(correctLine('今日は晴れ', words), '今日は晴れ');
  // 覚えた言葉なら、辞書の別の言葉に直さない
  assert.equal(correctLine('承継', words, new Set([...words, '承継'])), '承継');
});

test('ひらがなの部分', () => {
  assert.deepEqual(hiraganaRuns('にゅうりょく'), [[0, 'にゅうりょく']]);
  assert.deepEqual(hiraganaRuns('データをほぞんする'), [[3, 'をほぞんする']]);
  assert.deepEqual(hiraganaRuns('入力を'), []); // 1文字だけの「を」は対象外
  assert.deepEqual(hiraganaRuns('こーひー'), [[0, 'こーひー']]);
});

test('日本語としての自然さで候補を選ぶ', async () => {
  const { readFileSync } = await import('node:fs');
  const { parseWordCosts, segmentCost } = await import('../public/js/dictionary.js');
  const { chooseCandidate } = await import('../public/js/textfix.js');
  const costs = parseWordCosts(readFileSync(new URL('../public/dict/words.txt', import.meta.url), 'utf8'));
  assert.ok(costs.size > 50000);
  const nat = (t) => segmentCost(t, costs);
  assert.ok(nat('明日の会議') < nat('明目の会議'));
  assert.ok(nat('申請を承認する') < nat('申講を承誌する'));
  // 文字認識の1位が不自然なら、自然な候補を選ぶ
  assert.equal(chooseCandidate(['明目の会議', '明日の会議'], { naturalness: nat }).text, '明日の会議');
  assert.equal(chooseCandidate(['書類を提出する', '書類を提出す3'], { naturalness: nat }).text, '書類を提出する');
  // どちらも自然なら、文字認識の順番を尊重する
  assert.equal(chooseCandidate(['会議室', '会議'], { naturalness: nat }).text, '会議室');
});

test('辞書で直す: 字を足したり消したりしない（助詞が消えない）', async () => {
  const { readFileSync } = await import('node:fs');
  const { parseWordCosts, segmentCost } = await import('../public/js/dictionary.js');
  const costs = parseWordCosts(readFileSync(new URL('../public/dict/words.txt', import.meta.url), 'utf8'));
  const nat = (t) => segmentCost(t, costs);
  const known = { has: (w) => words.includes(w) || costs.has(w) };
  assert.equal(correctLine('データを', words, known, [], nat), 'データを');
  assert.equal(correctLine('承誌', words, known, [], nat), '承認');
  assert.equal(correctLine('顧客デ一タを登録', words, known, [], nat), '顧客データを登録');
});
