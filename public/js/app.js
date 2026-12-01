// アプリ全体のつなぎ込み: ボード一覧・同期・ツールバー・手書き整形
import { COLORS, emptyBoard, isValidId } from '../shared/ops.js';
import { Canvas } from './canvas.js';
import { Doc } from './doc.js';
import { recognizeLines } from './handwriting.js';
import { idbDel, idbGet, idbSet } from './idb.js';
import { alignNodes, analyzeInk, splitLineIntoChunks, splitLines, tidyBox, unifySizes } from './recognize.js';
import { chooseCandidate, normalizeForSearch, searchIndex, wordsOf } from './textfix.js';
import { BUILTIN_WORDS, buildWordList, correctLine, hiraganaRuns, parseWordCosts, segmentCost, weakChars } from './dictionary.js';
import { convertKana } from './handwriting.js';
import { Sync } from './sync.js';
import { GitHubSync, checkRepo, markForUpload } from './github-sync.js';
import { ShareManager, viewUrl } from './share.js';
import {
  getSyncConfig,
  githubApi,
  githubToken,
  isBlockedMixedContent,
  normalizeRepo,
  normalizeServer,
  resolveServer,
  serverSetting,
  setGithubToken,
  setSyncConfig,
} from './config.js';
import { rectsIntersect, snap } from './geometry.js';
import { debounce, el, hideToast, toast, uid } from './util.js';

const $ = (id) => document.getElementById(id);

// アプリを更新したら、sw.js の CACHE と一緒に変える
export const APP_VERSION = '2026.12.01-1';

const clientId = (() => {
  let id = localStorage.getItem('fc:client');
  if (!id) {
    id = uid(10);
    localStorage.setItem('fc:client', id);
  }
  return id;
})();

const state = {
  boards: [], // [{ id, name, updatedAt, nodeCount }]
  currentId: null,
  inkByBoard: new Map(),
  token: localStorage.getItem('fc:token') || '',
};

const doc = new Doc(clientId);
const canvas = new Canvas($('viewport'), doc);
let sync;

// ---------- ダイアログ ----------
function ask(title, value = '', { type = 'text', okLabel = 'OK' } = {}) {
  const dlg = $('dialog');
  $('dialogTitle').textContent = title;
  const input = $('dialogInput');
  input.type = type;
  input.value = value;
  $('dialogOk').textContent = okLabel;
  dlg.returnValue = '';
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? input.value.trim() : null), { once: true });
    dlg.showModal();
    input.select();
  });
}

// ---------- 認証（FLOW_TOKEN が設定されているサーバーのみ） ----------
async function ensureAuth(server) {
  if (!server) return;
  let cfg = { auth: false };
  try {
    cfg = await (await fetch(`${server}/api/config`, { signal: AbortSignal.timeout(5000) })).json();
  } catch {
    return; // オフライン
  }
  if (!cfg.auth) return;
  for (;;) {
    try {
      const res = await fetch(`${server}/api/boards`, { headers: { 'x-flow-token': state.token } });
      if (res.status !== 401) return;
    } catch {
      return;
    }
    const t = await ask('合言葉を入力してください（サーバーの FLOW_TOKEN）', '', { type: 'password' });
    if (t === null) return;
    state.token = t;
    localStorage.setItem('fc:token', t);
  }
}

// ---------- ボード一覧 ----------
function boardName(id) {
  return state.boards.find((b) => b.id === id)?.name || doc.board.name || '無題のボード';
}

function renderBoardList() {
  const list = $('boardList');
  list.replaceChildren(
    ...state.boards.map((b) => {
      const li = el(
        'li',
        { class: b.id === state.currentId ? 'active' : '', title: b.name },
        el('span', { class: 'b-name' }, b.name, el('br'), el('span', { class: 'b-meta' }, boardMeta(b))),
        el(
          'span',
          { class: 'b-actions' },
          el('button', { class: 'icon-btn mini', title: '共有（閲覧用リンク）', 'aria-label': '共有', 'data-act': 'share' }, icon('M15 8a3 3 0 100-6 3 3 0 000 6zM6 15a3 3 0 100-6 3 3 0 000 6zM15 22a3 3 0 100-6 3 3 0 000 6zM8.6 13.5l3.8 2.2M12.4 7.3L8.6 9.5')),
          el('button', { class: 'icon-btn mini', title: '名前を変更', 'aria-label': '名前を変更', 'data-act': 'rename' }, icon('M4 20h4L19 9l-4-4L4 16zM13 7l4 4')),
          el('button', { class: 'icon-btn mini', title: '削除', 'aria-label': '削除', 'data-act': 'delete' }, icon('M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3')),
        ),
      );
      li.addEventListener('click', (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'share') openShareDialog(b.id);
        else if (act === 'rename') renameBoard(b.id);
        else if (act === 'delete') deleteBoard(b.id);
        else {
          openBoard(b.id);
          if (window.matchMedia('(max-width: 900px)').matches) toggleSidebar(false);
        }
      });
      return li;
    }),
  );
}

function boardMeta(b) {
  const parts = [];
  if (typeof b.nodeCount === 'number') parts.push(`${b.nodeCount} ノード`);
  if (b.updatedAt) parts.push(new Date(b.updatedAt).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
  if (b.local && sync?.enabled) parts.push('未同期');
  return parts.join(' · ');
}

function icon(d) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  s.append(p);
  return s;
}

function setBoards(list) {
  const local = Object.entries(sync?.localCreated || {})
    .filter(([id]) => !list.some((b) => b.id === id))
    .map(([id, name]) => ({ id, name, local: true, updatedAt: Date.now() }));
  state.boards = [...local, ...list];
  idbSet('boards', state.boards);
  renderBoardList();
  if (state.currentId) $('boardName').value = boardName(state.currentId);
}

async function createBoard(name, { open = true } = {}) {
  const id = uid(12);
  const n = name || `ボード ${state.boards.length + 1}`;
  sync.ensure(id, n);
  state.boards.unshift({ id, name: n, local: true, updatedAt: Date.now(), nodeCount: 0 });
  renderBoardList();
  await idbSet(`board:${id}`, emptyBoard(id, n));
  if (open) await openBoard(id);
  return id;
}

async function renameBoard(id) {
  const name = await ask('ボード名', boardName(id), { okLabel: '変更' });
  if (name) applyRename(id, name);
}

function applyRename(id, name) {
  sync.rename(id, name);
  if (id === state.currentId && shareManager?.get(id)) setTimeout(updateShareSoon, 0);
  const b = state.boards.find((x) => x.id === id);
  if (b) b.name = name;
  if (id === state.currentId) {
    doc.board.name = name;
    $('boardName').value = name;
    saveCache();
  }
  renderBoardList();
}

async function deleteBoard(id) {
  const name = boardName(id);
  const msg = sync.enabled ? '他の端末からも消え、元に戻せません。' : 'この端末から消え、元に戻せません。';
  if (!confirm(`「${name}」を削除しますか？\n${msg}`)) return;
  // オフラインならこの端末からすぐ消し、削除はつながったときにサーバーへ送る
  if (sync.remove(id)) onBoardDeleted(id, { quiet: true });
}

async function onBoardDeleted(id, { quiet = false } = {}) {
  state.boards = state.boards.filter((b) => b.id !== id);
  idbSet('boards', state.boards);
  idbDel(`board:${id}`);
  state.inkByBoard.delete(id);
  renderBoardList();
  if (id === state.currentId) {
    if (!quiet) toast('このボードは削除されました');
    state.currentId = null;
    if (state.boards.length) await openBoard(state.boards[0].id);
    else await createBoard('はじめてのボード');
  }
}

/** 一覧の表示（ノード数・更新日時）を、開いているボードに合わせて更新 */
const touchBoardEntry = debounce(() => {
  const b = state.boards.find((x) => x.id === doc.id);
  if (!b) return;
  b.nodeCount = doc.nodes().length;
  b.updatedAt = Date.now();
  idbSet('boards', state.boards);
  renderBoardList();
}, 800);

// ---------- ボードを開く ----------
const saveCache = debounce(() => {
  if (state.currentId && doc.id === state.currentId) idbSet(`board:${doc.id}`, doc.board);
}, 500);

function saveView() {
  if (state.currentId) localStorage.setItem(`fc:view:${state.currentId}`, JSON.stringify(canvas.view));
}

async function openBoard(id) {
  if (!isValidId(id)) return;
  canvas.finishEdit();
  if (state.currentId) {
    saveView();
    state.inkByBoard.set(state.currentId, canvas.ink);
    saveCache.flush();
  }
  state.currentId = id;
  localStorage.setItem('fc:lastBoard', id);
  const name = state.boards.find((b) => b.id === id)?.name || '無題のボード';
  const cached = (await idbGet(`board:${id}`)) || emptyBoard(id, name);
  if (state.currentId !== id) return;
  doc.load(cached);
  resetHistory();
  doc.applyRemote(sync.pendingOps(id));
  canvas.setInk(state.inkByBoard.get(id) || []);
  $('boardName').value = name;
  renderBoardList();
  const v = localStorage.getItem(`fc:view:${id}`);
  if (v) {
    try {
      const saved = JSON.parse(v);
      if (canvas.zoomLocked) {
        // 固定中は拡大率を変えず、前回見ていた場所の中心を表示する
        const r = canvas.rect();
        canvas.centerOn({ x: (r.width / 2 - saved.x) / saved.k, y: (r.height / 2 - saved.y) / saved.k });
      } else {
        canvas.setView(saved);
      }
    } catch {
      canvas.fit();
    }
  } else {
    canvas.fit();
  }
  canvas.render();
  sync.join(id, name);
  updateUndo();
  updateHint();
}

// ---------- 同期の状態表示 ----------
function updateStatus() {
  const s = $('status');
  const pending = sync.pendingCount();
  let label;
  const st = sync.status;
  if (st === 'local') label = 'この端末のみ';
  else if (st === 'online') label = pending ? `送信中 ${pending}` : '同期済み';
  else if (st === 'connecting') label = '同期中…';
  else if (st === 'error') label = '同期エラー';
  else label = pending ? `オフライン（未送信 ${pending}）` : 'オフライン';
  s.dataset.state = st;
  s.querySelector('span').textContent = label;
  s.title =
    st === 'local'
      ? 'この端末だけに保存しています。押すと同期先を設定できます'
      : st === 'online'
        ? `${sync.label} と同期しています`
        : st === 'error'
          ? '同期できません。押して同期の設定を確認してください'
          : '接続が戻ると自動で同期します（押すと同期先を変更できます）';
}

// ---------- 同期の設定 ----------
/** ボードの中身を op の列にする（まだサーバーにないボードを送るとき） */
function boardToOps(board) {
  const ops = [];
  for (const k of ['node', 'edge']) {
    const coll = (k === 'node' ? board.nodes : board.edges) || {};
    for (const id in coll) {
      const e = coll[id];
      const { u, c, deleted, id: _id, ...v } = e;
      ops.push(deleted ? { t: 'del', k, id, u, c } : { t: 'put', k, id, v, u, c });
    }
  }
  return ops;
}

async function uploadBoards(ids) {
  for (const id of ids) {
    const board = id === doc.id ? doc.board : await idbGet(`board:${id}`);
    if (!board) continue;
    const ops = boardToOps(board);
    for (let i = 0; i < ops.length; i += 2000) {
      sync.raw({ type: 'ops', boardId: id, bid: uid(), ops: ops.slice(i, i + 2000) });
    }
  }
}

function currentMode() {
  const cfg = getSyncConfig();
  if (cfg) return cfg.mode;
  return sync.enabled ? 'server' : 'local';
}

function showModeFields() {
  const mode = $('syncForm').querySelector('input[name="mode"]:checked')?.value || 'local';
  document.querySelectorAll('.mode-fields').forEach((f) => (f.hidden = f.dataset.for !== mode));
  $('syncError').textContent = '';
}

function openSyncDialog() {
  const cfg = getSyncConfig();
  const mode = currentMode();
  $('syncForm').querySelector(`input[name="mode"][value="${mode}"]`).checked = true;
  $('ghRepo').value = cfg?.repo || '';
  $('ghToken').value = githubToken();
  $('syncInput').value = cfg?.server || serverSetting() || (sync.apiServer && sync.apiServer !== location.origin ? sync.apiServer : '');
  $('syncCurrent').textContent = sync.enabled ? `現在の同期先: ${sync.label}` : '現在: この端末だけに保存しています';
  showModeFields();
  $('syncDialog').returnValue = '';
  $('syncDialog').showModal();
}

/** 設定を保存し、送信待ちを残したまま読み込み直す */
async function applySyncConfig(cfg, beforeReload) {
  await idbSet(`board:${doc.id}`, doc.board);
  await sync.stop();
  if (beforeReload) await beforeReload();
  setSyncConfig(cfg);
  location.reload();
}

async function saveSyncSetting() {
  const mode = $('syncForm').querySelector('input[name="mode"]:checked')?.value || 'local';
  const err = (m) => {
    $('syncError').textContent = m;
    return false;
  };
  // 中身のないボード（初回に自動で作られたものなど）は送らずに片付ける
  const withContent = [];
  const empty = [];
  for (const b of state.boards) {
    const data = b.id === doc.id ? doc.board : await idbGet(`board:${b.id}`);
    const hasContent = data && (Object.keys(data.nodes || {}).length || Object.keys(data.edges || {}).length);
    (hasContent ? withContent : empty).push(b);
  }
  const boards = withContent.map((b) => ({ id: b.id, name: b.name }));
  const dropEmpty = async () => {
    const created = (await idbGet('localCreated')) || {};
    for (const b of empty) {
      await idbDel(`board:${b.id}`);
      delete created[b.id];
    }
    await idbSet('localCreated', created);
    await idbSet('boards', withContent);
    if (empty.some((b) => b.id === localStorage.getItem('fc:lastBoard'))) localStorage.removeItem('fc:lastBoard');
  };

  if (mode === 'local') {
    await applySyncConfig({ mode: 'local' });
    return true;
  }

  if (mode === 'github') {
    const repo = normalizeRepo($('ghRepo').value);
    const token = $('ghToken').value.trim();
    if (!repo) return err('リポジトリは「ユーザー名/リポジトリ名」の形で入力してください');
    if (!token) return err('アクセストークンを入力してください');
    $('syncError').textContent = '確認しています…';
    const check = await checkRepo({ api: githubApi(), repo, token });
    if (!check.ok) {
      return err(
        {
          notfound: 'リポジトリが見つかりません。名前と、トークンにそのリポジトリへのアクセス権があるかを確認してください',
          token: 'トークンが正しくないか、期限が切れています',
          readonly: 'このトークンでは書き込めません。Contents を「Read and write」にしてください',
          forbidden: 'GitHub に拒否されました。トークンの権限を確認してください',
          network: 'GitHub に接続できません。インターネット接続を確認してください',
        }[check.reason],
      );
    }
    if (!check.private && !confirm(`${repo} は公開リポジトリです。ボードの内容を誰でも見られるようになります。\nこのまま使いますか？（非公開リポジトリをおすすめします）`)) {
      return err('非公開のリポジトリを指定してください');
    }
    setGithubToken(token);
    // 今この端末にあるボードは、GitHub へまるごと送る（すでにあれば合成される）
    await applySyncConfig({ mode: 'github', repo }, async () => {
      await dropEmpty();
      await markForUpload(repo, boards);
    });
    return true;
  }

  // 自分のサーバー
  let origin = '';
  try {
    origin = normalizeServer($('syncInput').value);
  } catch {
    return err('アドレスの形式が正しくありません');
  }
  if (!origin) return err('サーバーのアドレスを入力してください');
  if (isBlockedMixedContent(origin)) {
    return err('このページは https なので、http のサーバーには接続できません。https のアドレスを指定するか、「GitHub に保存」を使ってください');
  }
  try {
    const res = await fetch(`${origin}/api/config`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(String(res.status));
  } catch {
    if (!confirm(`${origin} に今は接続できません。\nこのまま保存すると、つながったときに同期します。保存しますか？`)) return false;
  }
  await applySyncConfig({ mode: 'server', server: origin }, async () => {
    await dropEmpty();
    // 今この端末にあるボードは、新しい同期先へまるごと送る
    const created = (await idbGet('localCreated')) || {};
    for (const b of boards) created[b.id] = b.name;
    await idbSet('localCreated', created);
  });
  return true;
}

/** 起動時に、設定に合わせて同期の方式を選ぶ */
async function createSync() {
  const cfg = getSyncConfig();
  if (cfg?.mode === 'github' && cfg.repo && githubToken()) {
    return new GitHubSync({ repo: cfg.repo, token: githubToken(), api: githubApi(), getCurrent: () => (state.currentId === doc.id ? doc.board : null) });
  }
  let server = null;
  if (cfg?.mode === 'server') server = cfg.server || null;
  else if (!cfg) server = await resolveServer();
  if (server && isBlockedMixedContent(server)) toast('同期先が http のため接続できません。同期の設定を確認してください', { kind: 'error', duration: 6000 });
  await ensureAuth(server);
  return new Sync({ token: state.token, server });
}

// ---------- 手書き整形（OCR） ----------
let ocrRunning = false;

/**
 * 手書きを整形する。
 * @param mode 'all' = すべて / 'shapes' = 図形と線だけ（文字は手書きのまま） / 'text' = 文字だけ（図形は手書きのまま）
 */
async function runOCR(mode = 'all') {
  if (ocrRunning) return;
  canvas.finishEdit();
  closeOcrMenu();
  const strokes = canvas.ink;
  // 範囲を選んでいれば、その中の手書きだけを整形する
  const onlySelected = canvas.selInk.size > 0;
  // 対象にする手書き（文字ペン・図形ペンの区別で絞る。区別のない古い手書きはどちらにも含める）
  const subset = strokes
    .map((s, i) => i)
    .filter((i) => !onlySelected || canvas.selInk.has(strokes[i]))
    .filter((i) => (mode === 'shapes' ? strokes[i].kind !== 'text' : mode === 'text' ? strokes[i].kind !== 'shape' : true));
  if (!subset.length) {
    toast(
      mode === 'shapes'
        ? '整形する図形の手書きがありません（図形ペンで描いてください）'
        : mode === 'text'
          ? '整形する文字の手書きがありません（文字ペンで書いてください）'
          : 'ペンで図形・矢印・文字を書いてから押してください',
    );
    return;
  }
  ocrRunning = true;
  $('ocrBtn').disabled = true;
  try {
    const boardId = doc.id;
    const existing = doc.nodes();
    const result = analyzeInk(
      subset.map((i) => strokes[i]),
      { nodes: existing, edges: canvas.edgeLines() },
    );
    // 今回は整形しないものは、手書きのまま残す
    const skipped = new Set();
    if (mode === 'shapes') {
      result.texts.forEach((t) => t.idx.forEach((i) => skipped.add(i)));
      result.texts = [];
    } else if (mode === 'text') {
      result.shapes.forEach((sh) => sh.idx.forEach((i) => skipped.add(i)));
      result.connectors.forEach((c) => c.idx.forEach((i) => skipped.add(i)));
      result.texts = result.texts.filter((t) => {
        if (t.target.type === 'shape' || t.target.type === 'connector') {
          t.idx.forEach((i) => skipped.add(i));
          return false;
        }
        return true;
      });
      result.shapes = [];
      result.connectors = [];
    }

    // 文字の認識
    const lines = [];
    const spans = result.texts.map((t) => {
      const ls = splitLines(t.strokes);
      const start = lines.length;
      lines.push(...ls);
      return [start, ls.length];
    });
    const ks = strokes.map((s) => s.k || 1).sort((a, b) => a - b);
    // 長い行は数文字ずつに区切って読ませる（文字認識は1回に十数文字までしか読まず、後ろを捨てるため）
    const chunksOf = lines.map((l) => splitLineIntoChunks(l));
    const pieces = chunksOf.flat();
    let recog = { results: [], ok: true };
    if (pieces.length) {
      toast('文字を認識しています…', { duration: 0 });
      recog = await recognizeLines(pieces, { k: ks[Math.floor(ks.length / 2)], token: state.token, server: sync.apiServer });
      hideToast();
    }
    if (doc.id !== boardId) return;
    // 行ごとに、見た目のそっくりな字を直し、よく使う言葉・前に直した内容に合う候補を選ぶ
    const vocab = buildVocab();
    const corrections = loadCorrections();
    const raw = dictSettings.rawOcr;
    const costs = raw ? null : await loadWordCosts();
    const weakness = makeWeakness(costs);
    const cost = makeCost(costs);
    // かたまりごとに候補を選び、行としてつなげる
    let pieceIndex = 0;
    const partsOf = chunksOf.map((chunks) =>
      chunks.map((ink) => {
        const pi = pieceIndex++;
        const google = (recog.candidates?.[pi]?.length ? recog.candidates[pi] : [recog.results[pi]]).filter(Boolean);
        return { ink, google, choice: chooseCandidate(google, { vocab, corrections, weakness, cost, raw }) };
      }),
    );
    const googleOf = partsOf.map((parts) => (parts.length === 1 ? parts[0].google : [parts.map((p) => p.google[0] || '').join('')]));
    const chosen = partsOf.map((parts) => {
      if (parts.length === 1) return parts[0].choice;
      const read = parts.filter((p) => p.choice.text);
      if (!read.length) return { text: null, candidates: [] };
      const text = read.map((p) => p.choice.text).join('');
      // 行の候補: 各かたまりの j 番目の候補をつなげたもの
      const candidates = [text];
      for (let j = 1; j < 6; j++) {
        const c = read.map((p) => p.choice.candidates[j] ?? p.choice.text).join('');
        if (!candidates.includes(c)) candidates.push(c);
      }
      return { text, candidates };
    });
    // ひらがなを漢字に変換し（設定でオンのとき）、辞書の言葉に近ければ直す
    const lineChoice = raw ? chosen : await Promise.all(chosen.map((c) => refineLine(c, { vocab, costs, weakness })));
    if (doc.id !== boardId) return;
    // 「読み取りの詳細」用に、行ごとの Google の候補と、アプリが選んだ・直した結果を残す
    const detailOf = result.texts.map((_, i) => {
      const [start, count] = spans[i];
      return Array.from({ length: count }, (_, l) => ({
        google: googleOf[start + l],
        chosen: chosen[start + l].text,
        final: lineChoice[start + l].text,
        strokes: lines[start + l].length,
        ink: lines[start + l],
        parts: partsOf[start + l].map((p) => ({ google: p.google, chosen: p.choice.text, ink: p.ink })),
      }));
    });
    // 読み取ったままの文字（直したときに、どの読み間違いだったかを覚えるため）
    const rawOf = result.texts.map((_, i) => {
      const [start, count] = spans[i];
      return chosen
        .slice(start, start + count)
        .map((c) => c.text)
        .filter(Boolean)
        .join('\n')
        .trim();
    });
    const textOf = result.texts.map((_, i) => {
      const [start, count] = spans[i];
      const text = lineChoice
        .slice(start, start + count)
        .map((c) => c.text)
        .filter(Boolean)
        .join('\n')
        .trim();
      return corrections[text] || text;
    });

    // 間違えたときに選び直せるよう、候補の組み合わせも作っておく（行ごとに j 番目の候補をつなげる）
    const altsOf = result.texts.map((_, i) => {
      const [start, count] = spans[i];
      const out = [];
      for (let j = 0; j < 6; j++) {
        const text = Array.from({ length: count }, (_, l) => lineChoice[start + l].candidates[j] ?? lineChoice[start + l].text)
          .filter(Boolean)
          .join('\n')
          .trim();
        if (text && !out.includes(text)) out.push(text);
      }
      if (textOf[i] && !out.includes(textOf[i])) out.unshift(textOf[i]);
      return out;
    });

    const keepStrokes = new Set([...result.leftover, ...skipped]);
    const failed = [];
    let failedLines = 0;
    result.texts.forEach((t, i) => {
      if (!textOf[i]) {
        failed.push(i);
        t.idx.forEach((s) => keepStrokes.add(s));
        return;
      }
      // 一部の行だけ読めなかったときは、その行の手書きを残す（黙って消さない）
      const [start, count] = spans[i];
      for (let l = 0; l < count; l++) {
        // 行全体、または一部のかたまりが読めなかったら、その手書きを残す
        const unread = lineChoice[start + l]?.text ? partsOf[start + l].filter((p) => !p.choice.text).flatMap((p) => p.ink) : lines[start + l];
        if (!unread.length) continue;
        failedLines++;
        for (const pts of unread) {
          const k = t.strokes.indexOf(pts);
          if (k >= 0) keepStrokes.add(t.idx[k]);
        }
      }
    });

    const tx = doc.tx();
    let z = doc.maxZ();

    // 図形 → ノード
    let shapeNodes = result.shapes.map((s) => ({ id: uid(), shape: s.shape, color: 'default', text: '', ...tidyBox(s.shape, s.bbox) }));
    result.texts.forEach((t, i) => {
      if (t.target.type === 'shape' && textOf[i]) shapeNodes[t.target.index].text = textOf[i];
    });
    shapeNodes = unifySizes(shapeNodes);
    shapeNodes = shapeNodes.map((n) => ({ ...n, ...canvas.fitSize(n, n.text) }));
    const vis = canvas.visibleWorld(0);
    shapeNodes = alignNodes(
      shapeNodes,
      existing.filter((n) => rectsIntersect(n, vis)),
    ).map((n) => ({ ...n, x: snap(n.x, 5), y: snap(n.y, 5), z: ++z }));
    shapeNodes.forEach((n) => tx.put('node', n));
    result.texts.forEach((t, i) => {
      if (t.target.type === 'shape' && textOf[i]) rememberOcr(`node:${shapeNodes[t.target.index].id}`, altsOf[i], rawOf[i], detailOf[i]);
    });

    // 既存ノードの中に書いた文字 → 文字を追加
    result.texts.forEach((t, i) => {
      if (t.target.type !== 'node' || !textOf[i]) return;
      const n = doc.node(t.target.id);
      const prefix = n.text ? `${n.text}\n` : '';
      const text = prefix + textOf[i];
      tx.put('node', { id: n.id, text, ...canvas.fitSize(n, text) });
      rememberOcr(`node:${n.id}`, altsOf[i].map((a) => prefix + a), prefix + rawOf[i], detailOf[i]);
    });

    // 矢印 → 線
    const idOf = (ref) => (ref.type === 'node' ? ref.id : shapeNodes[ref.index].id);
    const labelFor = (type, key) =>
      result.texts
        .map((t, i) => (t.target.type === type && (t.target.index ?? t.target.id) === key ? textOf[i] : ''))
        .filter(Boolean)
        .join(' ');
    let edgeCount = 0;
    result.connectors.forEach((c, index) => {
      const from = idOf(c.from);
      const to = idOf(c.to);
      const label = labelFor('connector', index);
      const exists = doc.edges().find((e) => e.from === from && e.to === to);
      if (exists) {
        if (label) tx.put('edge', { id: exists.id, label });
        return;
      }
      const edgeId = uid();
      tx.put('edge', { id: edgeId, from, to, label, style: 'orthogonal', arrow: true });
      const li = result.texts.findIndex((t) => t.target.type === 'connector' && t.target.index === index);
      if (li >= 0 && textOf[li]) rememberOcr(`edge:${edgeId}`, altsOf[li], rawOf[li], detailOf[li]);
      edgeCount++;
    });

    // 既存の線の近くに書いた文字 → ラベル
    result.texts.forEach((t, i) => {
      if (t.target.type === 'edge' && textOf[i]) {
        tx.put('edge', { id: t.target.id, label: textOf[i] });
        rememberOcr(`edge:${t.target.id}`, altsOf[i], rawOf[i], detailOf[i]);
      }
    });

    // どこにも属さない文字 → テキストノード
    let textCount = 0;
    result.texts.forEach((t, i) => {
      if (t.target.type !== 'free' || !textOf[i]) return;
      const base = { id: uid(), shape: 'text', color: 'default', text: textOf[i], ...tidyBox('text', t.bbox) };
      tx.put('node', { ...base, ...canvas.fitSize(base, base.text), z: ++z });
      rememberOcr(`node:${base.id}`, altsOf[i], rawOf[i], detailOf[i]);
      textCount++;
    });

    // このボードで使っている言葉を覚えておく（次の整形で候補選びに使う）
    for (const n of existing) if (n.text) learnWords(n.text);

    // 整形は「図の変更」と「手書きが消えたこと」を1回の操作として元に戻せるようにする
    let committed = false;
    if (tx.size) {
      suppressDocHistory = true;
      committed = tx.commit().length > 0;
      suppressDocHistory = false;
    }
    // keepStrokes は絞り込んだ一覧の番号なので、元の番号に戻す。対象外だった手書きもそのまま残す
    const keepOriginal = new Set(strokes.map((_, i) => i).filter((i) => !subset.includes(i)));
    keepStrokes.forEach((i) => keepOriginal.add(subset[i]));
    const after = strokes.filter((_, i) => keepOriginal.has(i));
    // 計算した大きさで文字が収まりきらなければ、実際の表示に合わせて広げる
    canvas.growToFit(doc.nodes().filter((n) => n.text).map((n) => n.id));
    canvas.setInk(after);
    pushHistory({ doc: committed, ink: { type: 'replace', before: strokes, after } });
    if (shapeNodes.length) canvas.select(shapeNodes.map((n) => n.id));
    else canvas.select();

    const recognizedTexts = result.texts.length - failed.length;
    const keptNote = mode === 'shapes' && after.length ? ' ／ 文字は手書きのまま残しています' : mode === 'text' && after.length ? ' ／ 図形は手書きのまま残しています' : '';
    if (!tx.size && !recognizedTexts) {
      toast(lines.length && !recog.ok ? '文字認識サービスに接続できませんでした' : '図形として認識できませんでした。もう少し大きく、線を閉じて書いてみてください', { kind: 'error', duration: 4000 });
    } else if (lines.length && !recog.ok) {
      toast('図形と線を整えました。文字認識サービスに接続できないため、文字は手書きのまま残しています', { kind: 'error', duration: 5000 });
    } else {
      const parts = [];
      if (shapeNodes.length) parts.push(`図形 ${shapeNodes.length}`);
      if (edgeCount) parts.push(`線 ${edgeCount}`);
      if (recognizedTexts) parts.push(`文字 ${recognizedTexts}`);
      const scope = onlySelected ? '選んだ範囲を' : '';
      const fixNote = recognizedTexts ? ' ／ 文字が違うときは、選んで「直す」' : '';
      const unread = failed.length || failedLines ? ' ／ 読めなかった文字は手書きのまま残しています' : '';
      toast(`${scope}整形しました（${parts.join('・') || '変更'}）${unread || keptNote || fixNote}`, { duration: 4500 });
    }
  } catch (err) {
    console.error(err);
    toast('整形中にエラーが起きました', { kind: 'error' });
  } finally {
    ocrRunning = false;
    $('ocrBtn').disabled = false;
  }
}

// ---------- 選択中ツールバー ----------
const SHAPE_BUTTONS = [
  ['rect', '四角（処理）', 'M4 6h16v12H4z'],
  ['round', '角丸（開始・終了）', 'M9 6h6a6 6 0 010 12H9A6 6 0 019 6z'],
  ['diamond', 'ひし形（分岐）', 'M12 3l9 9-9 9-9-9z'],
  ['ellipse', '楕円', 'M12 6c5 0 9 2.7 9 6s-4 6-9 6-9-2.7-9-6 4-6 9-6z'],
  ['parallelogram', '平行四辺形（入出力）', 'M7 6h14l-4 12H3z'],
  ['text', 'テキストのみ', 'M5 6h14M12 6v13'],
];

function renderSelbar({ nodes, edges }) {
  const bar = $('selbar');
  const inkCount = canvas.selInk.size;
  if (!nodes.length && !edges.length && !inkCount) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  const items = [];
  const textBtn = (label, title, onclick, cls = '') => el('button', { class: `btn small ${cls}`, title, onclick }, label);
  // 選んだ範囲の手書きを整形
  if (inkCount) {
    items.push(el('span', { class: 'sel-label' }, `手書き ${inkCount}`));
    items.push(textBtn('整形', '選んだ範囲の手書きをすべて整形', () => runOCR('all'), 'primary'));
    items.push(textBtn('図形だけ', '選んだ範囲の図形と線だけ整形', () => runOCR('shapes')));
    items.push(textBtn('文字だけ', '選んだ範囲の文字だけ整形', () => runOCR('text')));
  }
  if (nodes.length) {
    if (items.length) items.push(el('span', { class: 'divider' }));
    const ns = nodes.map((id) => doc.node(id)).filter(Boolean);
    const shape = ns.every((n) => n.shape === ns[0]?.shape) ? ns[0]?.shape : null;
    const color = ns.every((n) => n.color === ns[0]?.color) ? ns[0]?.color : null;
    if (nodes.length === 1) {
      items.push(textBtn('直す', '文字を直す（候補から選ぶ・キーボード・手書き）', (e) => openFixMenu(e.currentTarget, 'node', nodes[0])));
    }
    items.push(
      textBtn(
        nodes.length > 1 ? '大きさをそろえる' : '文字に合わせる',
        nodes.length > 1 ? 'いちばん長い文字が入る大きさに、すべてそろえる' : '文字がちょうど入る大きさにする',
        () => unifySizesOf(nodes),
      ),
    );
    items.push(el('span', { class: 'divider' }));
    for (const [s, title, d] of SHAPE_BUTTONS) {
      items.push(
        el('button', { class: `icon-btn${shape === s ? ' active' : ''}`, title, 'aria-label': title, onclick: () => updateNodes(nodes, { shape: s }) }, icon(d)),
      );
    }
    items.push(el('span', { class: 'divider' }));
    for (const c of COLORS) {
      items.push(el('button', { class: `swatch c-${c}${color === c ? ' active' : ''}`, title: colorName(c), 'aria-label': colorName(c), onclick: () => updateNodes(nodes, { color: c }) }));
    }
    items.push(el('span', { class: 'divider' }));
    if (nodes.length === 1) {
      items.push(el('button', { class: 'icon-btn', title: '下に次のノードを追加（Tab）', 'aria-label': '下に次のノードを追加', onclick: () => canvas.addConnected(nodes[0], 'bottom') }, icon('M12 4v12M7 11l5 5 5-5M6 20h12')));
    }
    items.push(el('button', { class: 'icon-btn', title: '複製（Ctrl+D）', 'aria-label': '複製', onclick: () => canvas.duplicateSelection() }, icon('M8 8h12v12H8zM4 16V4h12')));
  }
  if (edges.length) {
    if (items.length) items.push(el('span', { class: 'divider' }));
    const es = edges.map((id) => doc.edge(id)).filter(Boolean);
    const style = es.every((e) => e.style === es[0]?.style) ? es[0]?.style : null;
    const arrow = es.every((e) => e.arrow);
    if (edges.length === 1) {
      items.push(textBtn('ラベルを直す', 'ラベルを直す（候補から選ぶ・キーボード・手書き）', (e) => openFixMenu(e.currentTarget, 'edge', edges[0])));
    }
    items.push(el('button', { class: `icon-btn${style === 'orthogonal' ? ' active' : ''}`, title: 'カギ線', 'aria-label': 'カギ線', onclick: () => updateEdges(edges, { style: 'orthogonal' }) }, icon('M4 18h7V6h9')));
    items.push(el('button', { class: `icon-btn${style === 'straight' ? ' active' : ''}`, title: '直線', 'aria-label': '直線', onclick: () => updateEdges(edges, { style: 'straight' }) }, icon('M4 20L20 4')));
    items.push(el('button', { class: `icon-btn${arrow ? ' active' : ''}`, title: '矢印の表示', 'aria-label': '矢印の表示', onclick: () => updateEdges(edges, { arrow: !arrow }) }, icon('M4 12h15M14 7l5 5-5 5')));
    items.push(el('button', { class: 'icon-btn', title: '向きを反対にする', 'aria-label': '向きを反対にする', onclick: () => reverseEdges(edges) }, icon('M7 7h13M16 3l4 4-4 4M17 17H4M8 13l-4 4 4 4')));
  }
  items.push(el('span', { class: 'divider' }));
  items.push(el('button', { class: 'icon-btn btn danger', title: '削除（Delete）', 'aria-label': '削除', onclick: () => canvas.deleteSelection() }, icon('M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3')));
  bar.replaceChildren(...items);
}

// ---------- 大きさをそろえる ----------
/**
 * 選んだノードを、いちばん長い文字が入る大きさにそろえる。
 * 幅は「最も長い文字が1行に入る幅」、高さはその幅で全部の文字が入る高さ。中心の位置は変えない。
 */
function unifySizesOf(ids) {
  const ns = ids.map((id) => doc.node(id)).filter(Boolean);
  // 複数のときは、枠のないテキストは対象外
  const targets = ns.length > 1 ? ns.filter((n) => n.shape !== 'text') : ns;
  if (!targets.length) return;
  const W = Math.max(...targets.map((n) => canvas.requiredSize(n.shape, n.text).w));
  const H = Math.max(...targets.map((n) => canvas.requiredSize(n.shape, n.text, W).h));
  const tx = doc.tx();
  for (const n of targets) {
    const cx = n.x + n.w / 2;
    const cy = n.y + n.h / 2;
    tx.put('node', { id: n.id, w: W, h: H, x: snap(cx - W / 2), y: snap(cy - H / 2) });
  }
  tx.commit();
  toast(targets.length > 1 ? `${targets.length} 個を ${W}×${H} にそろえました` : `${W}×${H} にしました`);
}

// ---------- 文字を直す ----------
/** 整形で読み取った文字の候補（ノード・線ごと）。この端末で開いている間だけ覚えておく */
const textCandidates = new Map();
/** 整形で読み取ったときの文字（直したかどうかを知るため） */
const ocrTexts = new Map();

const ocrDetails = new Map();

function rememberOcr(key, candidates, text, detail) {
  textCandidates.set(key, candidates);
  ocrTexts.set(key, text);
  if (detail) ocrDetails.set(key, detail);
}

/** 「読み取りの詳細」: Google が返した候補と、アプリが選んだ・直した結果を行ごとに見せる */
function showOcrDetail(key) {
  const detail = ocrDetails.get(key);
  const out = [];
  if (!detail) {
    out.push('このノードの読み取りの記録はありません（整形した直後、アプリを開いている間だけ見られます）。');
  } else {
    detail.forEach((d, i) => {
      out.push(`■ ${i + 1}行目（手書きの線 ${d.strokes} 本${d.parts?.length > 1 ? `・${d.parts.length} つに区切って読み取り` : ''}）`);
      if (d.parts?.length > 1) {
        d.parts.forEach((p, j) => {
          out.push(`  [${j + 1}] Google の候補: ${p.google.length ? p.google.map((c) => `「${c}」`).join(' ') : '（読み取れず）'}`);
          if (p.chosen !== (p.google[0] ?? null)) out.push(`      アプリが選んだ候補: 「${p.chosen ?? ''}」`);
        });
      } else {
        out.push(`  Google の候補: ${d.google.length ? d.google.map((c) => `「${c}」`).join(' ') : '（読み取れず）'}`);
      }
      if (!(d.parts?.length > 1) && d.chosen !== (d.google[0] ?? null)) out.push(`  アプリが選んだ候補: 「${d.chosen ?? ''}」`);
      if (d.final !== d.chosen) out.push(`  変換・辞書で直した結果: 「${d.final ?? ''}」`);
      out.push(`  結果: 「${d.final ?? '（読み取れず）'}」`);
    });
    out.push('');
    out.push(dictSettings.rawOcr ? '設定: 補正を使わない（Google の結果をそのまま使う）' : '設定: 補正を使う' + (dictSettings.kanaConvert ? '・ひらがなを漢字に変換する' : ''));
  }
  $('ocrDetailText').textContent = out.join('\n');
  // 行ごとに、文字認識に送った手書きを絵で見せる（最後の字まで送れているかを確かめるため）
  const box = $('ocrDetailInk');
  box.replaceChildren();
  const images = [];
  (detail || []).forEach((d, i) => {
    const parts = d.parts?.length > 1 ? d.parts : [{ ink: d.ink }];
    parts.forEach((p, j) => images.push({ ink: p.ink, label: parts.length > 1 ? `${i + 1}行目 [${j + 1}] に送った手書き` : `${i + 1}行目に送った手書き` }));
  });
  images.forEach((d) => {
    if (!d.ink?.length) return;
    const pts = d.ink.flat();
    const minX = Math.min(...pts.map((q) => q.x));
    const minY = Math.min(...pts.map((q) => q.y));
    const w = Math.max(...pts.map((q) => q.x)) - minX || 1;
    const h = Math.max(...pts.map((q) => q.y)) - minY || 1;
    const pad = Math.max(w, h) * 0.05;
    const NS = 'http://www.w3.org/2000/svg';
    const svgEl = document.createElementNS(NS, 'svg');
    svgEl.setAttribute('viewBox', `${minX - pad} ${minY - pad} ${w + pad * 2} ${h + pad * 2}`);
    svgEl.setAttribute('class', 'ocr-ink');
    const sw = Math.max(w, h) / 120;
    d.ink.forEach((stroke, si) => {
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', stroke.map((q, j) => `${j ? 'L' : 'M'}${q.x.toFixed(1)} ${q.y.toFixed(1)}`).join(' '));
      path.setAttribute('stroke-width', String(sw));
      // 書いた順に色を変える（最初が青、最後が赤）
      path.setAttribute('stroke', `hsl(${Math.round(220 - (si / Math.max(1, d.ink.length - 1)) * 220)} 70% 45%)`);
      svgEl.append(path);
    });
    box.append(el('div', { class: 'ocr-ink-label' }, `${d.label}（線 ${d.ink.length} 本・書いた順に 青 → 赤）`), svgEl);
  });
  $('ocrDetailDialog').showModal();
}

// ---------- 辞書と変換 ----------
const dictSettings = {
  // ひらがな → 漢字の変換は、最初はオフ（オンにすると行末の送り仮名が消えることがあったため）
  get kanaConvert() {
    return localStorage.getItem('fc:kanaConvertOn') === '1';
  },
  set kanaConvert(v) {
    localStorage.setItem('fc:kanaConvertOn', v ? '1' : '0');
  },
  // 補正を使わない（Google の結果をそのまま使う）
  get rawOcr() {
    return localStorage.getItem('fc:rawOcr') === '1';
  },
  set rawOcr(v) {
    localStorage.setItem('fc:rawOcr', v ? '1' : '0');
  },
  get userWords() {
    try {
      return JSON.parse(localStorage.getItem('fc:userWords')) || [];
    } catch {
      return [];
    }
  },
  set userWords(list) {
    localStorage.setItem('fc:userWords', JSON.stringify(list));
  },
};

let wordCostsPromise = null;
/** 日本語の単語リスト（Mozc の辞書から作ったもの）。最初の1回だけ読み込む */
function loadWordCosts() {
  wordCostsPromise ||= fetch('dict/words.txt')
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then(parseWordCosts)
    .catch(() => {
      wordCostsPromise = null;
      return null;
    });
  return wordCostsPromise;
}

/** 辞書の引き方（登録した言葉・覚えた言葉も辞書の言葉として扱う） */
function makeLookup(costs) {
  const userSet = new Set([...dictSettings.userWords, ...learnedWords()]);
  if (!costs && !userSet.size) return null;
  return { get: (w) => (userSet.has(w) ? 1500 : costs ? costs.get(w) : undefined) };
}

/** 「辞書に当てはまらない字」の数を返す関数 */
function makeWeakness(costs) {
  const lookup = makeLookup(costs);
  return lookup ? (t) => weakChars(t, lookup) : null;
}

/** 辞書で区切ったときのコスト（小さいほど自然）を返す関数 */
function makeCost(costs) {
  const lookup = makeLookup(costs);
  return lookup ? (t) => segmentCost(t, lookup) : null;
}

function learnedWords() {
  try {
    return JSON.parse(localStorage.getItem('fc:vocab')) || [];
  } catch {
    return [];
  }
}

/**
 * 1行の仕上げ:
 *  1) ひらがなの部分を漢字に変換する（設定でオフにできる）
 *  2) 登録した言葉・覚えた言葉・内蔵の言葉と1字だけ違えば直す
 * 変換前・補正前の文字も候補に残す。
 */
async function refineLine(choice, { vocab, costs, weakness }) {
  if (!choice.text) return choice;
  const words = buildWordList(dictSettings.userWords, learnedWords(), BUILTIN_WORDS);
  const wordSet = new Set(words);
  const known = { has: (w) => wordSet.has(w) || vocab.has(w) || Boolean(costs && costs.has(w)) };
  let text = choice.text;
  const extra = [];
  if (dictSettings.kanaConvert) {
    const runs = hiraganaRuns(text).filter(([, run]) => !wordSet.has(run));
    if (runs.length) {
      const converted = await Promise.all(runs.map(([, run]) => convertKana(run, { server: sync.apiServer, token: state.token })));
      const chars = [...text];
      for (let k = runs.length - 1; k >= 0; k--) {
        const [start, run] = runs[k];
        const cands = converted[k];
        if (!cands.length) continue;
        const pick = cands.find((c) => vocab.has(c) || wordSet.has(c)) || cands[0];
        chars.splice(start, [...run].length, ...pick);
      }
      const after = chars.join('');
      if (after !== text) {
        extra.push(text);
        text = after;
      }
    }
  }
  const trusted = new Set([...dictSettings.userWords, ...learnedWords()]);
  const corrected = correctLine(text, words, known, choice.candidates, weakness, trusted);
  if (corrected !== text) {
    extra.push(text);
    text = corrected;
  }
  return { text, candidates: [...new Set([text, ...extra, ...choice.candidates])] };
}

function openDictDialog() {
  $('kanaConvert').checked = dictSettings.kanaConvert;
  $('rawOcr').checked = dictSettings.rawOcr;
  $('userWords').value = dictSettings.userWords.join('\n');
  const learned = learnedWords().length;
  const fixes = Object.keys(loadCorrections()).length;
  $('dictLearned').textContent = `覚えた言葉 ${learned} 語・覚えた読み間違い ${fixes} 件`;
  $('dictDialog').showModal();
}

function bindDictDialog() {
  $('dictBtn').addEventListener('click', openDictDialog);
  $('dictForm').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'ok') return;
    dictSettings.kanaConvert = $('kanaConvert').checked;
    dictSettings.rawOcr = $('rawOcr').checked;
    dictSettings.userWords = [
      ...new Set(
        $('userWords')
          .value.split('\n')
          .map((w) => w.trim())
          .filter(Boolean),
      ),
    ].slice(0, 2000);
    toast('辞書を保存しました');
  });
  $('dictClearLearned').addEventListener('click', () => {
    if (!confirm('覚えた言葉と、覚えた読み間違いを消しますか？（登録した言葉は残ります）')) return;
    localStorage.removeItem('fc:vocab');
    localStorage.removeItem('fc:corrections');
    $('dictLearned').textContent = '覚えた言葉 0 語・覚えた読み間違い 0 件';
  });
}

// ---------- 読み間違いの学習 ----------
// 直した内容（読み取り結果 → 正しい文字）と、よく使う言葉を端末に覚えておき、次の整形で使う
function loadCorrections() {
  try {
    return JSON.parse(localStorage.getItem('fc:corrections')) || {};
  } catch {
    return {};
  }
}

function learnCorrection(wrong, right) {
  if (!right) return;
  // 直した後の言葉は、正しい言葉として覚える（辞書で別の言葉に直さないように）
  learnWords(right);
  if (!wrong || wrong === right || right.length > wrong.length * 3 + 5) return;
  const c = loadCorrections();
  delete c[wrong];
  c[wrong] = right;
  const keys = Object.keys(c);
  for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete c[k];
  localStorage.setItem('fc:corrections', JSON.stringify(c));
  learnWords(right);
}

function learnWords(text) {
  let words = [];
  try {
    words = JSON.parse(localStorage.getItem('fc:vocab')) || [];
  } catch {
    words = [];
  }
  const set = new Set(words);
  for (const w of wordsOf(text)) {
    set.delete(w);
    set.add(w);
  }
  localStorage.setItem('fc:vocab', JSON.stringify([...set].slice(-3000)));
}

/** よく使う言葉: 覚えている言葉 + 開いているボードの文字 */
function buildVocab() {
  let words = [];
  try {
    words = JSON.parse(localStorage.getItem('fc:vocab')) || [];
  } catch {
    words = [];
  }
  const set = new Set(words);
  for (const n of doc.nodes()) for (const w of wordsOf(n.text)) set.add(w);
  for (const e of doc.edges()) for (const w of wordsOf(e.label)) set.add(w);
  return set;
}

/** 整形した文字を直したら、その読み間違いを覚える */
function onTextFixed(k, id, after) {
  const key = `${k}:${id}`;
  const before = ocrTexts.get(key);
  if (before === undefined) return;
  ocrTexts.delete(key);
  if (after) learnCorrection(before, after);
}

function openFixMenu(anchor, k, id) {
  const item = doc.get(k, id);
  if (!item) return;
  const current = (k === 'node' ? item.text : item.label) || '';
  const cands = (textCandidates.get(`${k}:${id}`) || []).filter((c) => c && c !== current);
  const setText = (text) => {
    if (k === 'node') doc.tx().put('node', { id, text, ...canvas.fitSize(item, text) }).commit();
    else doc.tx().put('edge', { id, label: text }).commit();
    if (text) onTextFixed(k, id, text);
  };
  const entries = [];
  if (cands.length) {
    entries.push({ head: '読み取りの候補' });
    for (const c of cands.slice(0, 6)) entries.push({ label: c, onClick: () => setText(c), cand: true });
  }
  entries.push({ label: 'キーボードで入力', sub: '文字を打ち直す（Enter で改行）', onClick: () => canvas.startEdit(k, id) });
  if (ocrDetails.has(`${k}:${id}`)) {
    entries.push({ label: '読み取りの詳細', sub: 'Google の候補と、アプリが直した内容を見る', onClick: () => showOcrDetail(`${k}:${id}`) });
  }
  entries.push({
    label: '手書きで書き直す',
    sub: k === 'node' ? '文字を消して、ノードの中に書き直す' : 'ラベルを消して、線の近くに書き直す',
    onClick: () => {
      setText('');
      setTool('text');
      toast(k === 'node' ? 'ノードの中に書いて「整形」を押してください' : '線の近くに書いて「整形」を押してください', { duration: 4000 });
    },
  });
  openMenu(anchor, entries);
}

/** 小さなメニューを、ボタンの近くに出す */
function openMenu(anchor, entries) {
  hideToast();
  const menu = $('popMenu');
  menu.replaceChildren(
    ...entries.map((en) =>
      en.head
        ? el('div', { class: 'menu-head' }, en.head)
        : el(
            'button',
            {
              class: en.cand ? 'cand' : '',
              role: 'menuitem',
              onclick: () => {
                closeMenus();
                en.onClick();
              },
            },
            el('b', {}, en.label),
            en.sub ? el('small', {}, en.sub) : null,
          ),
    ),
  );
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const mh = menu.offsetHeight;
  const mw = menu.offsetWidth;
  const top = r.top - mh - 8 > 8 ? r.top - mh - 8 : r.bottom + 8;
  menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - mw - 8))}px`;
  menu.style.top = `${top}px`;
}

function closeMenus() {
  $('popMenu').hidden = true;
  closeOcrMenu();
}

function colorName(c) {
  return { default: '標準', blue: '青', green: '緑', yellow: '黄', red: '赤', purple: '紫', gray: 'グレー' }[c] || c;
}

function updateNodes(ids, patch) {
  const tx = doc.tx();
  for (const id of ids) {
    const n = doc.node(id);
    if (!n) continue;
    const next = { ...n, ...patch };
    if (patch.shape === 'diamond' && n.shape !== 'diamond') next.h = Math.max(n.h, 80);
    tx.put('node', { id, ...patch, ...canvas.fitSize(next, n.text) });
  }
  tx.commit();
  renderSelbar({ nodes: [...canvas.selNodes], edges: [...canvas.selEdges] });
}

function updateEdges(ids, patch) {
  const tx = doc.tx();
  for (const id of ids) if (doc.edge(id)) tx.put('edge', { id, ...patch });
  tx.commit();
  renderSelbar({ nodes: [...canvas.selNodes], edges: [...canvas.selEdges] });
}

function reverseEdges(ids) {
  const tx = doc.tx();
  for (const id of ids) {
    const e = doc.edge(id);
    if (e) tx.put('edge', { id, from: e.to, to: e.from });
  }
  tx.commit();
}

// ---------- 書き出し・読み込み ----------
function exportBoard() {
  const data = {
    format: 'flowchart-board',
    version: 1,
    name: doc.board.name || boardName(doc.id),
    nodes: doc.nodes().map(({ u, c, ...n }) => n),
    edges: doc.edges().map(({ u, c, ...e }) => e),
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `${data.name.replace(/[\\/:*?"<>|]/g, '_')}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function importBoard(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.nodes)) throw new Error('format');
    const id = await createBoard(data.name ? `${data.name}（読み込み）` : file.name.replace(/\.json$/, ''));
    const tx = doc.tx();
    const idMap = new Map();
    for (const n of data.nodes) {
      const nid = isValidId(n.id) ? n.id : uid();
      idMap.set(n.id, nid);
      tx.put('node', { ...n, id: nid });
    }
    for (const e of data.edges || []) {
      if (idMap.has(e.from) && idMap.has(e.to)) tx.put('edge', { ...e, id: isValidId(e.id) ? e.id : uid(), from: idMap.get(e.from), to: idMap.get(e.to) });
    }
    if (doc.id === id) tx.commit({ history: false });
    canvas.fit();
    toast(`${data.nodes.length} 個のノードを読み込みました`);
  } catch {
    toast('読み込めないファイルです', { kind: 'error' });
  }
}

// ---------- UI ----------
function toggleSidebar(open) {
  const app = $('app');
  const isOpen = !app.classList.contains('sidebar-closed');
  const next = open ?? !isOpen;
  app.classList.toggle('sidebar-closed', !next);
  $('scrim').hidden = !(next && window.matchMedia('(max-width: 900px)').matches);
  localStorage.setItem('fc:sidebar', next ? '1' : '0');
  setTimeout(() => canvas.requestRender(), 220);
}

const TOOL_INFO = {
  select: { name: '選択', hint: 'ノードを動かす・つなぐ・編集する。ペンで囲むと範囲選択（囲んだ手書きだけ整形、ノードの大きさをそろえる）、指でドラッグすると画面の移動' },
  text: { name: '文字ペン', hint: '文字を書く（黒）。ノードの中に書くとそのノードの文字、線の近くに書くと線のラベルになります' },
  shape: { name: '図形ペン', hint: '四角・角丸・ひし形・丸・平行四辺形の枠と、つなぐ線を書く（青）' },
  eraser: { name: '消しゴム', hint: 'なぞった手書き・ノード・線を消します（最初に触れたものの種類だけ消えます）' },
};

let toolHintUntil = 0;

function setTool(tool) {
  canvas.setTool(tool);
}

/** ツールが変わったとき（ボタン・キー・ペンのサイドボタンのどれでも） */
function onToolChanged() {
  const tool = canvas.tool;
  document.querySelectorAll('[data-tool]').forEach((b) => {
    const on = b.dataset.tool === tool;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
  toolHintUntil = Date.now() + 4000;
  updateHint();
  setTimeout(updateHint, 4100);
}

// ---------- 元に戻す / やり直す（図の変更と手書きを、操作した順にまとめて扱う） ----------
const history = { undo: [], redo: [] };
let suppressDocHistory = false;

function pushHistory(entry) {
  history.undo.push(entry);
  if (history.undo.length > 300) history.undo.shift();
  history.redo = [];
  doc.redoStack = [];
  updateUndo();
}

function resetHistory() {
  history.undo = [];
  history.redo = [];
  updateUndo();
}

function updateUndo() {
  $('undoBtn').disabled = !history.undo.length;
  $('redoBtn').disabled = !history.redo.length;
}

function updateHint() {
  const coarse = window.matchMedia('(pointer: coarse)').matches;
  let hint = '';
  if (Date.now() < toolHintUntil) {
    const info = TOOL_INFO[canvas.tool];
    hint = `${info.name}: ${info.hint}`;
  } else if (canvas.ink.length) {
    hint = '書き終わったら「整形 OCR」を押すと、図形・矢印・文字に変換されます';
  } else if (!doc.nodes().length) {
    hint =
      canvas.tool === 'shape'
        ? '四角・ひし形・丸を描き、図形どうしを線でつないでみましょう'
        : canvas.tool === 'text'
          ? '図形の中や線の近くに文字を書いてみましょう'
          : coarse
            ? 'ダブルタップでノードを追加 ／ 文字ペン・図形ペンで手書き ／ 2本指で移動・拡大'
            : 'ダブルクリックでノードを追加 ／ ドラッグで移動 ／ Ctrl+ホイールで拡大';
  }
  $('hint').textContent = hint;
}

function bindUI() {
  $('menuBtn').addEventListener('click', () => toggleSidebar());
  $('scrim').addEventListener('click', () => toggleSidebar(false));
  $('newBoard').addEventListener('click', async () => {
    const name = await ask('新しいボードの名前', `ボード ${state.boards.length + 1}`, { okLabel: '作成' });
    if (name !== null) {
      await createBoard(name);
      if (window.matchMedia('(max-width: 900px)').matches) toggleSidebar(false);
    }
  });
  $('boardName').addEventListener('change', (e) => {
    const name = e.target.value.trim();
    if (name && state.currentId) applyRename(state.currentId, name);
    else e.target.value = boardName(state.currentId);
  });
  $('boardName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.target.blur();
  });
  document.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
  $('ocrBtn').addEventListener('click', () => runOCR('all'));
  $('ocrMenuBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('ocrMenu');
    if (!menu.hidden) return closeOcrMenu();
    const r = $('ocrMenuBtn').getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(r.right - 200, window.innerWidth - 208))}px`;
    menu.style.top = `${r.bottom + 6}px`;
    menu.hidden = false;
  });
  $('ocrMenu').addEventListener('click', (e) => {
    const mode = e.target.closest('[data-ocr]')?.dataset.ocr;
    if (mode) runOCR(mode);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#ocrMenu, #ocrMenuBtn, #popMenu, #selbar')) closeMenus();
  });
  $('clearInk').addEventListener('click', () => canvas.clearInk());
  $('addNode').addEventListener('click', () => {
    const r = canvas.rect();
    const at = canvas.toWorld({ x: r.width / 2, y: r.height / 2 });
    // 画面中央が埋まっていたら少しずらす
    for (let i = 0; i < 30 && canvas.nodeAt(at); i++) at.y += 90;
    canvas.addNodeAt(at);
  });
  $('undoBtn').addEventListener('click', undo);
  $('redoBtn').addEventListener('click', redo);
  $('zoomIn').addEventListener('click', () => canvas.zoomBy(1.25));
  $('zoomOut').addEventListener('click', () => canvas.zoomBy(0.8));
  $('zoomLabel').addEventListener('click', () => {
    const r = canvas.rect();
    canvas.zoomAt({ x: r.width / 2, y: r.height / 2 }, 1 / canvas.view.k);
  });
  $('fitBtn').addEventListener('click', () => canvas.fit());
  $('zoomLockBtn').addEventListener('click', () => toggleZoomLock());
  canvas.addEventListener('zoom-lock', (e) => {
    const on = e.detail;
    $('zoomLockBtn').classList.toggle('active', on);
    $('zoomLockBtn').setAttribute('aria-pressed', String(on));
    $('zoomLockBtn').title = on ? '拡大率の固定を解除する（L）' : '拡大率を固定する（L）';
    for (const id of ['zoomIn', 'zoomOut', 'zoomLabel']) $(id).disabled = on;
  });
  canvas.setZoomLock(localStorage.getItem('fc:zoomLock') === '1', Number(localStorage.getItem('fc:zoomLockK')) || undefined);
  $('exportBtn').addEventListener('click', exportBoard);
  $('status').addEventListener('click', openSyncDialog);
  $('syncBtn').addEventListener('click', openSyncDialog);
  $('syncForm').addEventListener('change', (e) => {
    if (e.target.name === 'mode') showModeFields();
  });
  $('syncForm').addEventListener('submit', async (e) => {
    if (e.submitter?.value === 'cancel') return;
    e.preventDefault();
    await saveSyncSetting();
  });
  $('importInput').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) importBoard(f);
    e.target.value = '';
  });

  window.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t instanceof HTMLInputElement || t?.isContentEditable || document.querySelector('dialog[open]')) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === 'f') {
      e.preventDefault();
      openSearch();
      return;
    }
    // サイドボタンを PageDown / PageUp キーとして送るペン（Redmi / Xiaomi のスマートペンなど）
    if ((e.key === 'PageDown' || e.key === 'PageUp') && !mod && (canvas.penSeen || window.matchMedia('(pointer: coarse)').matches)) {
      e.preventDefault();
      if (!e.repeat) canvas.onPenButton(e.key === 'PageDown' ? 'barrel' : 'aux');
      return;
    }
    if (mod && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && key === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if (canvas.handleKey(e)) {
      e.preventDefault();
      return;
    }
    if (mod || e.altKey) return;
    if (key === 'v') setTool('select');
    else if (key === 't') setTool('text');
    else if (key === 'g') setTool('shape');
    else if (key === 'e') setTool('eraser');
    else if (key === 'p') setTool(canvas.tool === 'text' ? 'shape' : 'text');
    else if (key === 'f') canvas.fit();
    else if (key === 'l') toggleZoomLock();
    else if (key === '+' || key === '=') canvas.zoomBy(1.25);
    else if (key === '-') canvas.zoomBy(0.8);
    else if (key === 'r' && canvas.ink.length) runOCR(e.shiftKey ? 'shapes' : 'all');
  });

  canvas.addEventListener('selection', (e) => {
    $('popMenu').hidden = true;
    renderSelbar(e.detail);
  });
  canvas.addEventListener('view', () => {
    $('zoomLabel').textContent = `${Math.round(canvas.view.k * 100)}%`;
    saveViewSoon();
  });
  canvas.addEventListener('ink', (e) => {
    const n = e.detail;
    $('inkCount').hidden = !n;
    $('inkCount').textContent = String(n);
    updateUndo();
    updateHint();
  });
  canvas.addEventListener('tool', onToolChanged);
  canvas.addEventListener('edit', (e) => {
    $('editDone').hidden = !e.detail;
    if (e.detail) toast('Enter で改行、「完了」か Ctrl+Enter で入力を終わります', { duration: 2500 });
  });
  // 押した瞬間に文字の入力欄からフォーカスが外れないようにして、確実に入力を終える
  $('editDone').addEventListener('pointerdown', (e) => e.preventDefault());
  $('editDone').addEventListener('click', () => canvas.finishEdit());
  canvas.addEventListener('ink-history', (e) => pushHistory({ ink: e.detail }));
  canvas.addEventListener('text-edited', (e) => onTextFixed(e.detail.k, e.detail.id, e.detail.after));
  // 消しゴムで消した手書きとノード・線は、1回の操作として元に戻す
  canvas.addEventListener('erase-history', (e) => {
    const { items, docChanges } = e.detail;
    if (docChanges.length) {
      suppressDocHistory = true;
      doc.pushHistory(docChanges);
      suppressDocHistory = false;
    }
    pushHistory({ doc: docChanges.length > 0, ink: items.length ? { type: 'erase', items } : null });
  });
  canvas.addEventListener('pen-button', (e) => {
    const d = e.detail;
    if (d.unknown !== undefined) toast(`ペンのボタン（${d.unknown}）には何も割り当てていません`);
    else toast(TOOL_INFO[d.tool].name + 'にしました');
  });
  doc.addEventListener('history', () => {
    if (!suppressDocHistory) pushHistory({ doc: true });
  });
  bindPenTest();
  bindDictDialog();
  bindSearch();
  $('shareBtn').addEventListener('click', () => openShareDialog());
  // 共有しているボードが変わったら、共有の内容も更新する
  doc.addEventListener('change', (e) => {
    if (!e.detail.reset && e.detail.ops?.length && shareManager?.get(doc.id)) updateShareSoon();
  });
  // 単語リストは、手が空いたときに先に読み込んでおく（整形を速くするため）
  setTimeout(() => (window.requestIdleCallback ? requestIdleCallback(() => loadWordCosts()) : loadWordCosts()), 3000);
  $('penSwap').checked = localStorage.getItem('fc:penSwap') === '1';
  canvas.swapPenButtons = $('penSwap').checked;
  $('penSwap').addEventListener('change', (e) => {
    canvas.swapPenButtons = e.target.checked;
    localStorage.setItem('fc:penSwap', e.target.checked ? '1' : '0');
    toast(e.target.checked ? '1つ目のボタン: 消しゴム ／ 2つ目のボタン: ペンの切り替え' : '1つ目のボタン: ペンの切り替え ／ 2つ目のボタン: 消しゴム');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveView();
      saveCache.flush();
      sync?.flushNow();
    } else {
      sync?.reconnectNow();
    }
  });
  window.addEventListener('online', () => sync?.reconnectNow());
  window.addEventListener('pagehide', () => {
    saveView();
    sync?.flushNow();
  });
}

const saveViewSoon = debounce(saveView, 400);

// ---------- 共有（閲覧のみ） ----------
let shareManager = null;

function getShareManager() {
  const cfg = getSyncConfig();
  if (cfg?.mode !== 'github' || !cfg.repo || !githubToken()) return null;
  if (!shareManager || shareManager.repo !== cfg.repo) shareManager = new ShareManager({ repo: cfg.repo, token: githubToken(), api: githubApi() });
  return shareManager;
}

const SHARE_ERRORS = {
  permission:
    'GitHub のトークンに Gist の権限がありません。GitHub の Settings → Developer settings → Fine-grained tokens で、このアプリのトークンを選んで「Edit」→ Permissions の「Add permissions」→「Account」で Gists を「Read and write」にして保存してください（トークンの入れ直しは不要です）。',
  network: 'GitHub に接続できません。インターネット接続を確かめてください。',
  notfound: '共有の記録が見つかりません。',
  other: 'GitHub でエラーが起きました。少し待ってからもう一度試してください。',
};

async function openShareDialog(boardId = state.currentId) {
  if (boardId !== state.currentId) await openBoard(boardId);
  $('shareError').textContent = '';
  $('shareDialog').showModal();
  await renderShareBody();
}

async function renderShareBody() {
  const body = $('shareBody');
  const m = getShareManager();
  if (!m) {
    body.replaceChildren(
      el('p', { class: 'dialog-text' }, '共有するには、ボードを GitHub に保存する設定が必要です（☰ →「同期の設定」→「GitHub に保存」）。'),
      el('button', { type: 'button', class: 'btn', onclick: () => ($('shareDialog').close(), openSyncDialog()) }, '同期の設定を開く'),
    );
    return;
  }
  body.replaceChildren(el('p', { class: 'dialog-text' }, '確認しています…'));
  try {
    if (!m.loaded) await m.load();
  } catch (err) {
    body.replaceChildren();
    $('shareError').textContent = SHARE_ERRORS[err.reason] || SHARE_ERRORS.other;
    return;
  }
  const entry = m.get(doc.id);
  const name = boardName(doc.id);
  if (!entry) {
    body.replaceChildren(
      el('p', { class: 'dialog-text' }, `「${name}」の閲覧用リンクを作ります。リンクを知っている人は誰でも、このボードの図と文字を見られます（編集はできません）。`),
      el('p', { class: 'dialog-note' }, 'ボードの内容（ノード・線・文字だけ）を、GitHub の「シークレット Gist」（一覧や検索に出ない場所）に書き出します。トークンなどの情報は含めません。編集するたびに数秒で更新されます。'),
      el('p', { class: 'dialog-note' }, '編集もできるリンクは、まだ使えません（トークンを隠しておく中継サーバーが必要なため）。'),
      el('button', { type: 'button', class: 'btn primary', onclick: createShare }, '閲覧用リンクを作る'),
    );
    return;
  }
  const url = viewUrl(entry.gistId);
  const linkInput = el('input', { class: 'share-link', readonly: true, value: url, 'aria-label': '閲覧用リンク' });
  linkInput.addEventListener('focus', () => linkInput.select());
  const when = entry.updatedAt ? new Date(entry.updatedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  body.replaceChildren(
    el('p', { class: 'dialog-text' }, `「${name}」は閲覧用リンクで共有しています（閲覧のみ）。`),
    el('div', { class: 'share-row' }, linkInput, el('button', { type: 'button', class: 'btn primary', onclick: () => copyText(url) }, 'コピー')),
    el(
      'ol',
      { class: 'dialog-note share-steps' },
      el('li', {}, 'Notion のページで「/embed」と入力し、「埋め込み」を選ぶ'),
      el('li', {}, 'このリンクを貼り付けて「リンクを埋め込む」'),
      el('li', {}, '枠の大きさは、Notion 上で角をドラッグして調整できます'),
    ),
    el('p', { class: 'dialog-note' }, `Notion の暗い表示に合わせるときは、リンクの最後に「&theme=dark」を付けてください。${when ? ` 最終更新: ${when}` : ''}`),
    el(
      'div',
      { class: 'share-row' },
      el('button', { type: 'button', class: 'btn', onclick: () => updateShareNow(true) }, '今すぐ最新にする'),
      el('button', { type: 'button', class: 'btn danger', onclick: stopShare }, '共有をやめる'),
    ),
  );
}

async function createShare() {
  const m = getShareManager();
  $('shareError').textContent = '';
  try {
    await m.create(doc.board);
    toast('閲覧用リンクを作りました');
  } catch (err) {
    $('shareError').textContent = SHARE_ERRORS[err.reason] || SHARE_ERRORS.other;
  }
  await renderShareBody();
}

async function stopShare() {
  if (!confirm('共有をやめますか？ 閲覧用リンクは使えなくなります（Notion に埋め込んだものも表示されなくなります）。')) return;
  try {
    await getShareManager().remove(doc.id);
    toast('共有をやめました');
  } catch (err) {
    $('shareError').textContent = SHARE_ERRORS[err.reason] || SHARE_ERRORS.other;
  }
  await renderShareBody();
}

/** 共有しているボードが変わったら、共有の内容も更新する（数秒まとめて） */
async function updateShareNow(manual = false) {
  const m = getShareManager();
  if (!m || !m.get(doc.id)) return;
  try {
    await m.update(doc.board);
    if (manual) {
      toast('共有の内容を最新にしました');
      renderShareBody();
    }
  } catch (err) {
    if (manual) $('shareError').textContent = SHARE_ERRORS[err.reason] || SHARE_ERRORS.other;
  }
}
const updateShareSoon = debounce(() => updateShareNow(false), 4000);

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('リンクをコピーしました');
  } catch {
    const input = document.querySelector('.share-link');
    input?.focus();
    input?.select();
    toast('リンクを選びました。長押し（または Ctrl+C）でコピーしてください');
  }
}

// ---------- ノードの検索 ----------
const search = { results: [], active: -1, token: 0 };

function openSearch() {
  canvas.finishEdit();
  $('searchPanel').hidden = false;
  const input = $('searchInput');
  input.focus();
  input.select();
  runSearch();
}

function closeSearch() {
  $('searchPanel').hidden = true;
  search.results = [];
  search.active = -1;
  canvas.setSearchHits([]);
}

const runSearchSoon = debounce(() => runSearch(), 150);

/** 一致した部分を <mark> で囲んだ要素を作る（全角・半角などの違いを無視して探す） */
function highlightText(text, query) {
  const q = normalizeForSearch(query);
  const chars = [...text];
  // 元の1文字ごとに、そろえた文字列のどこに当たるかを記録する
  let norm = '';
  const starts = [];
  for (const c of chars) {
    starts.push(norm.length);
    norm += normalizeForSearch(c);
  }
  const at = norm.indexOf(q);
  const span = el('div', { class: 'r-text' });
  if (at < 0) {
    span.textContent = text;
    return span;
  }
  const from = starts.findIndex((p, i) => p <= at && (i === starts.length - 1 || starts[i + 1] > at));
  let to = from;
  while (to < chars.length && starts[to] < at + q.length) to++;
  span.append(chars.slice(0, from).join(''), el('mark', {}, chars.slice(from, to).join('')), chars.slice(to).join(''));
  return span;
}

async function runSearch() {
  const query = $('searchInput').value;
  const all = $('searchAll').checked;
  const token = ++search.token;
  const results = [];
  if (normalizeForSearch(query)) {
    const scan = (boardId, name, board) => {
      const found = [];
      for (const n of Object.values(board.nodes || {})) {
        if (!n.deleted && searchIndex(n.text, query) >= 0) found.push({ boardId, name, k: 'node', id: n.id, text: n.text, x: n.x, y: n.y });
      }
      for (const e of Object.values(board.edges || {})) {
        if (e.deleted || searchIndex(e.label, query) < 0) continue;
        const a = board.nodes?.[e.from];
        found.push({ boardId, name, k: 'edge', id: e.id, text: e.label, x: a?.x ?? 0, y: a?.y ?? 0 });
      }
      // 上から下、左から右の順に並べる
      found.sort((p, q) => p.y - q.y || p.x - q.x);
      results.push(...found);
    };
    scan(doc.id, boardName(doc.id), doc.board);
    if (all) {
      for (const b of state.boards) {
        if (b.id === doc.id) continue;
        const data = await idbGet(`board:${b.id}`);
        if (token !== search.token) return;
        if (data) scan(b.id, b.name, data);
      }
    }
  }
  if (token !== search.token) return;
  search.results = results.slice(0, 300);
  search.active = search.results.length ? 0 : -1;
  canvas.setSearchHits(search.results.filter((r) => r.boardId === doc.id && r.k === 'node').map((r) => r.id));
  renderSearchResults(query);
}

function renderSearchResults(query) {
  const list = $('searchResults');
  const q = normalizeForSearch(query);
  $('searchCount').textContent = !q ? '文字を入れると探します' : search.results.length ? `${search.results.length} 件` : '見つかりません';
  list.replaceChildren(
    ...search.results.map((r, i) => {
      const li = el(
        'li',
        { class: i === search.active ? 'active' : '', role: 'option' },
        highlightText(r.text, query),
        el('div', { class: 'r-meta' }, `${r.boardId === doc.id ? 'このボード' : r.name}・${r.k === 'node' ? 'ノード' : '線のラベル'}`),
      );
      li.addEventListener('click', () => jumpToResult(i));
      return li;
    }),
  );
}

async function jumpToResult(i) {
  const r = search.results[i];
  if (!r) return;
  search.active = i;
  if (r.boardId !== state.currentId) {
    await openBoard(r.boardId);
    await runSearch();
    search.active = search.results.findIndex((x) => x.boardId === r.boardId && x.id === r.id);
  }
  canvas.focusOn(r.k, r.id);
  renderSearchResults($('searchInput').value);
  // スマホでは一覧がキャンバスを隠すので、移動したら閉じる
  if (window.matchMedia('(max-width: 640px)').matches) $('searchPanel').hidden = true;
}

function bindSearch() {
  $('searchBtn').addEventListener('click', () => ($('searchPanel').hidden ? openSearch() : closeSearch()));
  $('searchClose').addEventListener('click', closeSearch);
  $('searchInput').addEventListener('input', runSearchSoon);
  $('searchAll').addEventListener('change', () => runSearch());
  $('searchInput').addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSearch();
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (!search.results.length) return;
      // Enter を押すたびに次の結果へ
      const i = search.active < 0 ? 0 : e.shiftKey ? (search.active - 1 + search.results.length) % search.results.length : search.active;
      jumpToResult(i).then(() => {
        if (!e.shiftKey) search.active = (i + 1) % search.results.length;
      });
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!search.results.length) return;
      const d = e.key === 'ArrowDown' ? 1 : -1;
      search.active = (search.active + d + search.results.length) % search.results.length;
      renderSearchResults($('searchInput').value);
      $('searchResults').children[search.active]?.scrollIntoView({ block: 'nearest' });
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      $('searchInput').select();
    }
  });
  // 図が変わったら、一致の表示を更新する
  doc.addEventListener('change', () => {
    if (!$('searchPanel').hidden) runSearchSoon();
  });
}

function toggleZoomLock() {
  canvas.setZoomLock(!canvas.zoomLocked);
  localStorage.setItem('fc:zoomLock', canvas.zoomLocked ? '1' : '0');
  localStorage.setItem('fc:zoomLockK', String(canvas.view.k));
  toast(canvas.zoomLocked ? `拡大率を ${Math.round(canvas.view.k * 100)}% で固定しました（2本指では移動だけ）` : '拡大率の固定を解除しました');
}

function closeOcrMenu() {
  $('ocrMenu').hidden = true;
}

/** ペンのボタン確認: ブラウザに届いた pointer イベントの中身を表示する */
function bindPenTest() {
  const area = $('penTestArea');
  const log = $('penTestLog');
  const lines = [];
  const BUTTON_NAMES = { 0: 'ペン先/なし', 1: '2つ目（中）', 2: '1つ目（右）', 5: '消しゴム' };
  const describe = (e) => {
    const bits = [];
    if (e.buttons & 1) bits.push('ペン先');
    if (e.buttons & 2) bits.push('1つ目');
    if (e.buttons & 4) bits.push('2つ目');
    if (e.buttons & 32) bits.push('消しゴム');
    return `${e.type.replace('pointer', '')} 種類=${e.pointerType} button=${e.button}${BUTTON_NAMES[e.button] ? `(${BUTTON_NAMES[e.button]})` : ''} buttons=${e.buttons}[${bits.join('+') || 'なし'}] 筆圧=${e.pressure.toFixed(2)}`;
  };
  let lastButtons = -1;
  const onEvent = (e) => {
    e.preventDefault();
    // 動いているだけのイベントは、ボタンの状態が変わったときだけ記録する
    if (e.type === 'pointermove' && e.buttons === lastButtons) return;
    lastButtons = e.buttons;
    lines.unshift(describe(e));
    lines.length = Math.min(lines.length, 12);
    log.textContent = lines.join('\n');
    if (e.pointerType === 'pen' && (e.buttons & 2 || e.button === 2)) area.textContent = '1つ目のボタン: 届いています';
    else if (e.pointerType === 'pen' && (e.buttons & 4 || e.button === 1)) area.textContent = '2つ目のボタン: 届いています';
    else if (e.pointerType === 'pen' && (e.buttons & 32 || e.button === 5)) area.textContent = '消しゴム: 届いています';
  };
  for (const t of ['pointerdown', 'pointermove', 'pointerup']) area.addEventListener(t, onEvent);
  // ボタンをキーボードのキーとして送るペンもあるので、キーも記録する
  const onKey = (e) => {
    if (!$('penTestDialog').open) return;
    e.preventDefault();
    lines.unshift(`${e.type} key=${e.key} code=${e.code} keyCode=${e.keyCode}`);
    lines.length = Math.min(lines.length, 12);
    log.textContent = lines.join('\n');
    area.textContent = `キー「${e.key || e.code}」が届いています`;
  };
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKey, true);
  area.addEventListener('auxclick', (e) => {
    lines.unshift(`auxclick button=${e.button}`);
    log.textContent = lines.join('\n');
  });
  area.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    lines.unshift('contextmenu（長押し・右クリック相当）');
    log.textContent = lines.join('\n');
  });
  $('penTestBtn').addEventListener('click', () => {
    lines.length = 0;
    log.textContent = '';
    area.textContent = 'ここでペンを使う';
    $('penTestDialog').showModal();
  });
}

function applyHistory(entry, dir) {
  if (entry.doc) {
    if (dir === 'undo') doc.undo();
    else doc.redo();
  }
  if (entry.ink) canvas.applyInkRecord(entry.ink, dir);
}

function undo() {
  canvas.finishEdit();
  const entry = history.undo.pop();
  if (entry) {
    applyHistory(entry, 'undo');
    history.redo.push(entry);
  }
  updateUndo();
}

function redo() {
  canvas.finishEdit();
  const entry = history.redo.pop();
  if (entry) {
    applyHistory(entry, 'redo');
    history.undo.push(entry);
  }
  updateUndo();
}

// ---------- 起動 ----------
async function main() {
  bindUI();
  if (localStorage.getItem('fc:sidebar') === '0' || window.matchMedia('(max-width: 900px)').matches) {
    $('app').classList.add('sidebar-closed');
  }
  setTool('select');
  sync = await createSync();
  await sync.init();
  sync.addEventListener('error', (e) => toast(e.detail, { kind: 'error', duration: 6000 }));
  sync.addEventListener('renamed', (e) => {
    const b = state.boards.find((x) => x.id === e.detail.id);
    if (b) b.name = e.detail.name;
    if (e.detail.id === state.currentId) $('boardName').value = e.detail.name;
    renderBoardList();
  });
  sync.addEventListener('open', (e) => uploadBoards(e.detail));
  sync.addEventListener('status', updateStatus);
  sync.addEventListener('pending', updateStatus);
  sync.addEventListener('boards', (e) => setBoards(e.detail));
  sync.addEventListener('board-deleted', (e) => onBoardDeleted(e.detail));
  sync.addEventListener('snapshot', (e) => {
    const snap = e.detail;
    if (snap.id !== doc.id) return;
    sync.flushNow();
    const keep = new Set(sync.pendingOps(snap.id).map((op) => `${op.k}:${op.id}`));
    doc.mergeSnapshot(snap, keep);
    const b = state.boards.find((x) => x.id === snap.id);
    if (b && snap.name && b.name !== snap.name) {
      b.name = snap.name;
      renderBoardList();
    }
    if (snap.name) $('boardName').value = snap.name;
    saveCache();
    updateHint();
  });
  sync.addEventListener('ops', (e) => doc.applyRemote(e.detail));

  doc.addEventListener('change', (e) => {
    const { ops, local } = e.detail;
    if (local && ops.length) sync.send(doc.id, ops);
    if (ops.length) touchBoardEntry();
    saveCache();
    updateUndo();
    if (!e.detail.reset) updateHint();
    if (canvas.selNodes.size || canvas.selEdges.size) {
      if (!canvas.action) renderSelbar({ nodes: [...canvas.selNodes], edges: [...canvas.selEdges] });
    }
  });

  state.boards = (await idbGet('boards')) || [];
  setBoards(state.boards.filter((b) => !b.local));
  sync.connect();

  // 最初に開くボード: 前回のボード → 一覧の先頭 → サーバーの一覧を待つ → 新規作成
  const last = localStorage.getItem('fc:lastBoard');
  let target = state.boards.find((b) => b.id === last)?.id || (last && (await idbGet(`board:${last}`)) ? last : null);
  if (!target && state.boards.length) target = state.boards[0].id;
  if (!target && sync.enabled) {
    const list = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 10000);
      sync.addEventListener(
        'boards',
        (e) => {
          clearTimeout(timer);
          resolve(e.detail);
        },
        { once: true },
      );
    });
    target = list?.[0]?.id;
  }
  if (target) await openBoard(target);
  else await createBoard('はじめてのボード');

  $('appVersion').textContent = `バージョン ${APP_VERSION}`;
  // 共有の記録を読んでおく（共有しているボードを編集したら、共有の内容も更新するため）
  setTimeout(() => getShareManager()?.load().catch(() => {}), 4000);
  if ('serviceWorker' in navigator && window.isSecureContext) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
    // 新しい版が入ったら、作業中でなければ読み込み直して切り替える
    navigator.serviceWorker.addEventListener('controllerchange', async () => {
      if (!hadController) return;
      if (!canvas.ink.length && !canvas.editing && !canvas.action) {
        await idbSet(`board:${doc.id}`, doc.board);
        await sync.stop();
        location.reload();
      } else {
        toast('新しい版があります。書き終わったら、アプリを開き直してください', { duration: 6000 });
      }
    });
  }
}

main();

// テストやデバッグ用
window.__flow = { doc, canvas, get sync() { return sync; }, state, runOCR };
