import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseCandidate, fixLookalikes, wordsOf } from '../public/js/textfix.js';
import { splitLines } from '../public/js/recognize.js';
import { scribble, jitter, polyline } from './fixtures.js';

test('見た目がそっくりな字を、前後の文字から直す', () => {
  assert.equal(fixLookalikes('入カ'), '入力');
  assert.equal(fixLookalikes('工ラー'), 'エラー');
  assert.equal(fixLookalikes('メ一ル'), 'メール');
  assert.equal(fixLookalikes('人ロ'), '人口');
  assert.equal(fixLookalikes('第ー'), '第一');
  assert.equal(fixLookalikes('データをへんしゅう'), 'データをへんしゅう');
  assert.equal(fixLookalikes('ヘルプ'), 'ヘルプ');
  assert.equal(fixLookalikes('あへい'), 'あへい');
  assert.equal(fixLookalikes('カ'), 'カ'); // 1文字だけなら判断できないのでそのまま
  assert.equal(fixLookalikes('力ード'), 'カード');
  assert.equal(fixLookalikes('Yes'), 'Yes');
});

test('候補選び: 前に直した内容、よく使う言葉を優先する', () => {
  // 見た目の修正が先頭に来る
  assert.equal(chooseCandidate(['入カ', '人カ']).text, '入力');
  // よく使う言葉に一致する候補
  const vocab = new Set(['承認']);
  assert.equal(chooseCandidate(['水認', '承認', '永認'], { vocab }).text, '承認');
  // 前に直した読み間違い
  assert.equal(chooseCandidate(['開治'], { corrections: { 開治: '開始' } }).text, '開始');
  // 候補は重複なし・選んだものが先頭
  const r = chooseCandidate(['A', 'B', 'A']);
  assert.deepEqual(r.candidates, ['A', 'B']);
  assert.equal(chooseCandidate([]).text, null);
});

test('単語の取り出し', () => {
  assert.deepEqual(wordsOf('開始\n入力する\nA'), ['開始', '入力する']);
});

test('行分け: 1行の文字を2行に分けない', () => {
  // 「二」のように横線だけの字
  const ni = [jitter(polyline([{ x: 0, y: 0 }, { x: 30, y: 0 }], 6), 1), jitter(polyline([{ x: -3, y: 16 }, { x: 33, y: 16 }], 6), 1)];
  assert.equal(splitLines(ni).length, 1);
  // 濁点のような小さな線は、行にならない
  const withDots = [...scribble(0, 0, 24), jitter(polyline([{ x: 26, y: -12 }, { x: 28, y: -8 }], 3), 0.5)];
  assert.equal(splitLines(withDots).length, 1);
  // はっきり離れた2行は分ける
  assert.equal(splitLines([...scribble(0, 0, 24), ...scribble(0, 60, 24)]).length, 2);
});

test('行分け: 行間を詰めて書いた2行・少し重なった2行も分ける', () => {
  // 字の高さ 24 に対して、行間 4（詰めて書いた）
  const tight = [...scribble(0, 8, 24), ...scribble(30, 8, 24), ...scribble(0, 44, 24), ...scribble(30, 44, 24)];
  const lines = splitLines(tight);
  assert.equal(lines.length, 2);
  assert.ok(lines[0].every((s) => s[0].y < 40));
  // 下の行の字が上の行に少しかかっている（隙間なし）
  const overlap = [...scribble(0, 8, 24), ...scribble(30, 8, 24), ...scribble(60, 8, 24), ...scribble(0, 38, 24), ...scribble(30, 38, 24), ...scribble(60, 38, 24)];
  assert.equal(splitLines(overlap).length, 2);
  // 3行
  assert.equal(splitLines([...scribble(0, 8, 24), ...scribble(0, 44, 24), ...scribble(0, 80, 24)]).length, 3);
});

test('行分け: 書いた順を保つ', () => {
  const a = [{ x: 50, y: 0, t: 100 }, { x: 60, y: 10, t: 110 }];
  const b = [{ x: 0, y: 0, t: 200 }, { x: 10, y: 10, t: 210 }];
  const [line] = splitLines([b, a]);
  assert.deepEqual(line, [a, b]);
});

test('行分け: 縦に長い字が並んだ1行は、途中で切らない', () => {
  // 縦線の長い字（高さ 60）と、上下に分かれた短い線
  const tall = [];
  for (let i = 0; i < 4; i++) {
    const x = i * 40;
    tall.push(jitter(polyline([{ x: x + 15, y: 0 }, { x: x + 15, y: 60 }], 10), 1));
    tall.push(jitter(polyline([{ x, y: 5 }, { x: x + 30, y: 5 }], 6), 1));
    tall.push(jitter(polyline([{ x, y: 55 }, { x: x + 30, y: 55 }], 6), 1));
  }
  assert.equal(splitLines(tall).length, 1);
});

test('候補選び: 字数の少ない候補は、辞書にあっても選ばない（最後の字を消さない）', () => {
  const vocab = new Set(['データ', '承認']);
  assert.equal(chooseCandidate(['データを', 'データ'], { vocab }).text, 'データを');
  assert.equal(chooseCandidate(['承認する', '承認'], { vocab, weakness: (t) => (t === '承認' ? 0 : 5) }).text, '承認する');
  // 字数が同じなら、辞書の言葉を優先する
  assert.equal(chooseCandidate(['水認', '承認'], { vocab }).text, '承認');
});

test('実際の読み取り: 1位が最後の字を落としていたら、続きの候補を使う', async () => {
  const { readFileSync } = await import('node:fs');
  const { parseWordCosts, weakChars, segmentCost } = await import('../public/js/dictionary.js');
  const costs = parseWordCosts(readFileSync(new URL('../public/dict/words.txt', import.meta.url), 'utf8'));
  const weakness = (t) => weakChars(t, costs);
  const cost = (t) => segmentCost(t, costs);
  // タブレットで実際に Google から返ってきた候補（1行目）
  const line1 = [
    '待機スペースで待っていた保護', '待機スペースで待っていた保護し', '待機スペースで待っていた保護者', '待機スペースで待っていた保護有',
    '待機スペースで待っていた保護に', '待機スペースで待っていた保護有し', '待機スペースで待っていた保護教', '待機スペースで待っていた保護ス',
    '待機スペースで待っていた保護者に', '待機スペースで待っていた保護者し',
  ];
  assert.equal(chooseCandidate(line1, { weakness, cost }).text, '待機スペースで待っていた保護者に');
  // 2行目: 「Pレ」は英字の V
  const line2 = [
    'Pレの上映を提案・実施した', 'PVの上映を提案・実施した', 'pレの上映を提案・実施した', 'Pレの上映を提案実施した', 'Pレの上映を捉案・実施した',
    'PVの上映を提案実施した', 'pVの上映を提案・実施した', 'pレの上映を提案実施した', 'Pvの上映を提案・実施した', 'PVの上映を捉案・実施した',
  ];
  assert.equal(chooseCandidate(line2, { weakness, cost }).text, 'PVの上映を提案・実施した');
  // 1位が完全なら、短い・長い候補が少しあっても1位のまま
  assert.equal(chooseCandidate(['データを保存する', 'データを保存', 'データを保存するし'], { weakness, cost }).text, 'データを保存する');
});

test('英字の隣のカタカナ', () => {
  assert.equal(fixLookalikes('Pレ'), 'PV');
  assert.equal(fixLookalikes('pレ'), 'pv');
  assert.equal(fixLookalikes('ロK'), 'OK');
  assert.equal(fixLookalikes('レベル'), 'レベル');
  assert.equal(fixLookalikes('Aレベル'), 'Aレベル'); // 後ろがカタカナなら「レ」のまま
});

test('長い1行は、字と字の間で数文字ずつに区切る', async () => {
  const { splitLineIntoChunks } = await import('../public/js/recognize.js');
  // 字の大きさ 24・字間 8 で 20文字（1字 = 3本の線）
  const chars = Array.from({ length: 20 }, (_, i) => scribble(i * 32, 0, 24));
  const strokes = chars.flat();
  const chunks = splitLineIntoChunks(strokes, 8);
  assert.ok(chunks.length >= 3, `chunks: ${chunks.length}`);
  // 字の途中で切らない（どのかたまりも、線の数が3の倍数）
  for (const c of chunks) assert.equal(c.length % 3, 0);
  assert.equal(chunks.reduce((n, c) => n + c.length, 0), strokes.length);
  // 各かたまりは8文字ぶんの幅以内
  for (const c of chunks) {
    const xs = c.flat().map((p) => p.x);
    assert.ok(Math.max(...xs) - Math.min(...xs) <= 32 * 8 * 1.2);
  }
  // 短い行は区切らない
  assert.equal(splitLineIntoChunks(chars.slice(0, 6).flat(), 8).length, 1);
});

test('検索: 全角半角・大文字小文字・ひらがなカタカナ・改行の違いを無視する', async () => {
  const { searchIndex } = await import('../public/js/textfix.js');
  assert.ok(searchIndex('データを保存する', 'でーた') >= 0);
  assert.ok(searchIndex('ＰＶの上映', 'pv') >= 0);
  assert.ok(searchIndex('申請書を\n提出する', '申請書を提出') >= 0);
  assert.ok(searchIndex('ログイン', 'ろぐいん') >= 0);
  assert.equal(searchIndex('承認', '却下'), -1);
  assert.equal(searchIndex('承認', ''), -1);
});
