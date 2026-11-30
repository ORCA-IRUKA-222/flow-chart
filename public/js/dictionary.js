// 辞書による文字認識の補正（DOM に依存しないので Node のテストからも使える）
//
//  - フローチャートや業務でよく使う言葉を内蔵した辞書
//  - 読み取った文字が辞書の言葉と1〜2字だけ違うとき、辞書の言葉に直す
//  - ひらがなの部分を見つける（漢字に変換するため）

/** 内蔵の辞書（フローチャート・業務・IT でよく使う言葉） */
export const BUILTIN_WORDS = `
開始 終了 処理 判定 判断 分岐 条件 入力 出力 表示 確認 承認 却下 差し戻し 申請 依頼 受付 受理 登録 更新 削除 変更 修正 追加 作成 保存 読み込み 書き込み
送信 受信 返信 通知 連絡 報告 相談 共有 送付 提出 回収 集計 計算 検索 照会 抽出 選択 並べ替え 印刷 出力する 入力する 確認する 承認する 申請する 登録する
完了 未完了 保留 中止 再開 継続 繰り返し 反復 待機 終了する 開始する 戻る 次へ 進む 分類 振り分け 振分 判定する 判断する 処理する 実行 実施 対応
はい いいえ あり なし 有り 無し 成功 失敗 正常 異常 エラー 例外 警告 注意 問題 不具合 障害 復旧 調査 原因 対策 改善 検討 評価 分析 設計 開発 テスト 試験 検証 運用 保守 導入 移行 リリース
データ ファイル フォルダ システム サーバー サーバ データベース ネットワーク アプリ アプリケーション 画面 ボタン メニュー フォーム 入力欄 一覧 詳細 設定 管理 管理者 担当者 利用者 ユーザー ユーザ 顧客 取引先 業者 社員 上司 部長 課長 係長 担当 窓口 本人 申請者 承認者 作業者
ログイン ログアウト パスワード 認証 権限 アカウント メール メールアドレス 電話 電話番号 住所 氏名 名前 日付 日時 時刻 期限 期日 締切 予定 スケジュール 会議 打ち合わせ 面談 面接 研修
注文 受注 発注 納品 出荷 入荷 在庫 棚卸 仕入 仕入れ 販売 売上 請求 請求書 支払 支払い 入金 出金 振込 精算 経費 見積 見積書 見積もり 契約 契約書 発行 押印 署名 決裁 稟議 予算 費用 金額 合計 税込 税抜
書類 資料 帳票 伝票 報告書 議事録 マニュアル 手順 手順書 業務 作業 工程 手続き 手続 流れ 準備 確定 決定 判明 発生 受け取り 受取 引き渡し 引渡 保管 廃棄 返却 返品 交換 修理 点検 検査 検品 梱包 配送 配達
OK NG Yes No YES NO
`
  .split(/\s+/)
  .filter(Boolean);

export const isHiragana = (c) => /[ぁ-ゖゝゞ]/.test(c);

/** ひらがなが続いている部分 [開始位置, 文字列]（長音「ー」もひらがなの続きとして含める） */
export function hiraganaRuns(text, minLength = 2) {
  const runs = [];
  const chars = [...text];
  let start = -1;
  for (let i = 0; i <= chars.length; i++) {
    const c = chars[i];
    const inRun = c !== undefined && (isHiragana(c) || (c === 'ー' && start >= 0));
    if (inRun && start < 0) start = i;
    if (!inRun && start >= 0) {
      const run = chars.slice(start, i).join('');
      if ([...run].length >= minLength) runs.push([start, run]);
      start = -1;
    }
  }
  return runs;
}

/** 2つの文字列の違い（置き換え・挿入・削除の回数） */
export function editDistance(a, b) {
  const A = [...a];
  const B = [...b];
  let prev = Array.from({ length: B.length + 1 }, (_, j) => j);
  for (let i = 1; i <= A.length; i++) {
    const cur = [i];
    for (let j = 1; j <= B.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (A[i - 1] === B[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[B.length];
}

/** 長さに応じて、直してよい違いの数 */
function allowedDistance(len) {
  if (len >= 7) return 2;
  if (len >= 2) return 1;
  return 0;
}

/**
 * 1行の文字を、辞書の言葉に合わせて直す。
 *  - 行全体が辞書の言葉と少しだけ違えば、その言葉にする
 *  - 行の一部（3文字以上）が辞書の言葉と1字だけ違えば、そこを直す
 *  - 読み取った文字そのものが辞書・よく使う言葉にあれば、何もしない
 *  - 当てはまる言葉が複数あるとき（例: 発汗する → 発行する？発注する？）は、文字認識のほかの候補に
 *    その言葉（またはその位置の字）が出ていれば選ぶ。決められなければ直さない（間違って直すより安全）
 * @param text          読み取った1行
 * @param words         辞書の言葉
 * @param known         そのまま正しいとみなす言葉の集合（辞書 + よく使う言葉）
 * @param alternatives  文字認識のほかの候補（同じ行）
 */
export function correctLine(text, words, known = new Set(words), alternatives = [], weakness = null, trusted = new Set()) {
  const t = (text || '').trim();
  if (!t || known.has(t)) return text;
  // 直した結果で「辞書に当てはまらない字」がはっきり減るときだけ直す。
  // 登録した言葉・覚えた言葉に直すときは1つ減れば十分、内蔵の言葉なら2つ以上減ること
  const better = (fixed, W) => !weakness || weakness(fixed) <= weakness(t) - (trusted.has(W.join('')) ? 1 : 2);
  const chars = [...t];
  const len = chars.length;
  const alts = alternatives.filter((a) => a && a !== t).map((a) => [...a]);
  // ほかの候補が、その言葉（またはその位置の字）を支持しているか
  const supported = (W, at) =>
    alts.some((a) => a.join('').includes(W.join('')) || (at !== null && W.every((c, j) => a[at + j] === c || chars[at + j] === c)));
  const pick = (cands, at) => {
    if (cands.length === 1) return cands[0];
    const backed = cands.filter((W) => supported(W, at));
    return backed.length === 1 ? backed[0] : null;
  };

  // 1) 行全体
  const maxD = allowedDistance(len);
  if (maxD > 0) {
    let bestD = Infinity;
    let cands = [];
    for (const w of words) {
      const W = [...w];
      // 字数は文字認識を信じる（字を足したり消したりしない。「データを」を「データ」にしないため）
      if (W.length !== len) continue;
      let d = 0;
      for (let j = 0; j < len && d <= maxD; j++) if (W[j] !== chars[j]) d++;
      if (d > maxD) continue;
      if (d < bestD) {
        bestD = d;
        cands = [W];
      } else if (d === bestD) {
        cands.push(W);
      }
    }
    if (cands.length) {
      const W = pick(cands, 0);
      if (W && better(W.join(''), W)) return W.join('');
      return text;
    }
  }
  // 2) 行の一部（同じ長さの区間で、1字だけ違う3文字以上の言葉）
  const matches = new Map(); // 位置 -> 言葉の一覧
  for (const w of words) {
    const W = [...w];
    if (W.length < 3 || W.length >= len) continue;
    for (let i = 0; i + W.length <= len; i++) {
      let diff = 0;
      for (let j = 0; j < W.length && diff <= 1; j++) if (chars[i + j] !== W[j]) diff++;
      if (diff !== 1 || known.has(chars.slice(i, i + W.length).join(''))) continue;
      if (!matches.has(i)) matches.set(i, []);
      matches.get(i).push(W);
    }
  }
  for (const [i, cands] of [...matches.entries()].sort((a, b) => a[0] - b[0])) {
    // 長い言葉を優先（「データベース」と「データ」なら前者）
    const longest = Math.max(...cands.map((c) => c.length));
    const W = pick(
      cands.filter((c) => c.length === longest),
      i,
    );
    if (W) {
      const fixed = [...chars];
      fixed.splice(i, W.length, ...W);
      if (better(fixed.join(''), W)) return fixed.join('');
    }
  }
  return text;
}

/** 辞書の言葉の一覧を作る（登録した言葉 → 覚えた言葉 → 内蔵の辞書の順。重複なし） */
export function buildWordList(userWords = [], learned = [], builtin = BUILTIN_WORDS) {
  const base = [...userWords, ...learned, ...builtin].map((w) => String(w).trim()).filter((w) => w.length >= 1 && w.length <= 40);
  // 漢字2文字の言葉には「〜する」の形も加える（例: 発行 → 発行する）。フローチャートの処理によく出る
  const verbs = base.filter((w) => /^[\u4E00-\u9FFF]{2}$/.test(w)).map((w) => `${w}する`);
  return [...new Set([...base, ...verbs])];
}

// ---------- 日本語としての自然さ（単語に区切ったときのコスト） ----------
const WORD_PENALTY = 2000; // 1語ごとの追加コスト（短い言葉に細かく区切りすぎないように）
const SINGLE_KANJI_PENALTY = 3500;

/** words.txt（「言葉<TAB>コスト」の行）を読み込む */
export function parseWordCosts(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    map.set(line.slice(0, tab), Number(line.slice(tab + 1)) || 0);
  }
  return map;
}

function unknownCost(c) {
  if (/\s/.test(c)) return 0;
  if (/[A-Za-z0-9]/.test(c)) return 2500;
  if (/[㐀-鿿]/.test(c)) return 9000;
  if (/[ぁ-ヿ]/.test(c)) return 6000;
  return 3000; // 記号など
}

/**
 * 文字列を辞書の言葉に区切ったときの最小コスト（小さいほど日本語として自然）。
 * 辞書にない字は1字ずつ高いコストになる。
 */
export function segmentCost(text, costs, maxLen = 12) {
  const chars = [...text];
  const n = chars.length;
  const best = new Array(n + 1).fill(Infinity);
  best[0] = 0;
  for (let i = 0; i < n; i++) {
    if (best[i] === Infinity) continue;
    best[i + 1] = Math.min(best[i + 1], best[i] + unknownCost(chars[i]));
    let w = '';
    for (let L = 1; L <= maxLen && i + L <= n; L++) {
      w += chars[i + L - 1];
      const c = costs.get(w);
      // 漢字1字だけの言葉は、読み間違いでばらばらの字が並んだときにも当てはまってしまうので高めにする
      const single = L === 1 && /[\u3400-\u9FFF]/.test(w) ? SINGLE_KANJI_PENALTY : 0;
      if (c !== undefined) best[i + L] = Math.min(best[i + L], best[i] + c + WORD_PENALTY + single);
    }
  }
  return best[n];
}

/**
 * 辞書の言葉で区切ったとき、「当てはまらない字」がいくつ残るか（0 なら全部が辞書の言葉で説明できる）。
 * 辞書にない字と、漢字1字だけの言葉（読み間違いでばらばらの字が並んだときにも当てはまる）を数える。
 * 区切り方は、当てはまらない字が最も少なくなるものを選ぶ（同じならコストの小さいもの）。
 */
export function weakChars(text, costs, maxLen = 12) {
  const chars = [...text];
  const n = chars.length;
  const weak = new Array(n + 1).fill(Infinity);
  const cost = new Array(n + 1).fill(Infinity);
  weak[0] = 0;
  cost[0] = 0;
  const relax = (j, w, c) => {
    if (w < weak[j] || (w === weak[j] && c < cost[j])) {
      weak[j] = w;
      cost[j] = c;
    }
  };
  for (let i = 0; i < n; i++) {
    if (weak[i] === Infinity) continue;
    const ch = chars[i];
    const ignorable = /[\s\p{P}\p{S}A-Za-z0-9]/u.test(ch);
    relax(i + 1, weak[i] + (ignorable ? 0 : 1), cost[i] + unknownCost(ch));
    let w = '';
    for (let L = 1; L <= maxLen && i + L <= n; L++) {
      w += chars[i + L - 1];
      const c = costs.get(w);
      if (c === undefined) continue;
      const lone = L === 1 && /[\u3400-\u9FFF]/.test(w) ? 1 : 0;
      relax(i + L, weak[i] + lone, cost[i] + c + WORD_PENALTY);
    }
  }
  return weak[n];
}
