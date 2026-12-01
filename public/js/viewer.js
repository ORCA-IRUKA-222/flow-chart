// 共有されたボードの閲覧用ページ（view.html?g=<Gist の ID>）。
// 編集はできない。GitHub のトークンなど、持ち主の端末の情報は一切読まない（このページには読む処理がない）。
import { Canvas } from './canvas.js';
import { Doc } from './doc.js';
import { SHARE_FILE, snapshotToBoard } from './share.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const gistId = params.get('g') || '';
// テスト用に GitHub API の場所を差し替えられる（?api=...）。この端末の中のテスト用サーバーだけ許す
const apiParam = params.get('api') || '';
const API = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(apiParam) ? apiParam : 'https://api.github.com';
const POLL_MS = 60000;

// 見た目の明るさ: ?theme=light / ?theme=dark（Notion のテーマに合わせたいとき）
const theme = params.get('theme');
if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;

const doc = new Doc('viewer');
const canvas = new Canvas($('viewport'), doc);
canvas.readOnly = true;
canvas.setTool('select');

let etag = null;
let first = true;

function message(text) {
  const box = $('viewerMessage');
  box.textContent = text;
  box.hidden = !text;
}

async function load() {
  if (!/^[A-Za-z0-9]+$/.test(gistId)) {
    $('viewerTitle').textContent = 'フローチャート';
    message('共有リンクが正しくありません');
    return;
  }
  let res;
  try {
    res = await fetch(`${API}/gists/${gistId}`, {
      headers: { Accept: 'application/vnd.github+json', ...(etag ? { 'If-None-Match': etag } : {}) },
      cache: 'no-store',
    });
  } catch {
    $('viewerStatus').textContent = '閲覧のみ・オフライン';
    return;
  }
  if (res.status === 304) return;
  if (res.status === 404) {
    $('viewerTitle').textContent = 'フローチャート';
    message('このボードは共有されていません（共有が終わったか、リンクが違います）');
    doc.load(snapshotToBoard({ nodes: [], edges: [] }));
    return;
  }
  if (!res.ok) {
    $('viewerStatus').textContent = res.status === 403 ? '閲覧のみ・しばらくしてから更新します' : '閲覧のみ・読み込めませんでした';
    return;
  }
  etag = res.headers.get('ETag');
  const gist = await res.json();
  const file = gist.files?.[SHARE_FILE];
  if (!file) {
    message('共有の内容が見つかりません');
    return;
  }
  let text = file.content;
  if (file.truncated && file.raw_url) text = await (await fetch(file.raw_url)).text();
  let snap;
  try {
    snap = JSON.parse(text);
  } catch {
    message('共有の内容を読み込めませんでした');
    return;
  }
  const view = { ...canvas.view };
  doc.load(snapshotToBoard(snap));
  message('');
  const name = snap.name || 'フローチャート';
  $('viewerTitle').textContent = name;
  document.title = `${name}（閲覧）`;
  const when = snap.updatedAt ? new Date(snap.updatedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  $('viewerStatus').textContent = `閲覧のみ${when ? `・${when} 更新` : ''}`;
  if (first) {
    first = false;
    // 画面の大きさが決まってから全体を表示する
    requestAnimationFrame(() => requestAnimationFrame(() => canvas.fit()));
  } else {
    canvas.setView(view); // 更新しても、見ている場所はそのまま
  }
  canvas.render();
}

canvas.addEventListener('view', () => ($('zoomLabel').textContent = `${Math.round(canvas.view.k * 100)}%`));
$('zoomIn').addEventListener('click', () => canvas.zoomBy(1.25));
$('zoomOut').addEventListener('click', () => canvas.zoomBy(0.8));
$('zoomLabel').addEventListener('click', () => {
  const r = canvas.rect();
  canvas.zoomAt({ x: r.width / 2, y: r.height / 2 }, 1 / canvas.view.k);
});
$('fitBtn').addEventListener('click', () => canvas.fit());

load();
setInterval(() => {
  if (document.visibilityState === 'visible') load();
}, POLL_MS);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') load();
});

window.__viewer = { doc, canvas };
