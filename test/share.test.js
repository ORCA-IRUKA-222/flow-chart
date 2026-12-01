// ボードの共有（閲覧のみ）のテスト
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeGitHub } from './fake-github.js';
import { ShareManager, boardSnapshot, snapshotToBoard, viewUrl } from '../public/js/share.js';

const board = {
  id: 'b1',
  name: '業務フロー',
  nodes: {
    n1: { id: 'n1', x: 0, y: 0, w: 140, h: 60, shape: 'rect', color: 'default', text: '開始', z: 1, u: 5, c: 'dev' },
    n2: { id: 'n2', deleted: true, u: 6, c: 'dev' },
  },
  edges: { e1: { id: 'e1', from: 'n1', to: 'n1', label: '', style: 'orthogonal', arrow: true, u: 7, c: 'dev' } },
};

test('共有用の中身には、見るのに必要なものだけを入れる', () => {
  const snap = boardSnapshot(board);
  assert.equal(snap.name, '業務フロー');
  assert.deepEqual(snap.nodes.map((n) => n.id), ['n1']); // 削除したノードは入れない
  assert.equal('u' in snap.nodes[0] || 'c' in snap.nodes[0], false); // 同期用の情報は入れない
  const json = JSON.stringify(snap);
  assert.ok(!json.includes('token') && !json.includes('github_pat'));
  const back = snapshotToBoard(snap);
  assert.equal(back.nodes.n1.text, '開始');
  assert.equal(back.edges.e1.from, 'n1');
});

test('閲覧用リンクを作る・更新する・やめる', async () => {
  const gh = await startFakeGitHub();
  try {
    const m = new ShareManager({ repo: 'owner/data', token: 'good-token', api: gh.api });
    const entry = await m.create(board);
    const gist = gh.gists.get(entry.gistId);
    assert.equal(gist.public, false); // シークレット Gist
    assert.equal(JSON.parse(gist.files['board.json']).nodes[0].text, '開始');
    // 共有の記録はデータ用リポジトリへ
    assert.equal(gh.read('shares.json').b1.gistId, entry.gistId);
    // 同じボードをもう一度共有しても、同じリンク
    assert.equal((await m.create(board)).gistId, entry.gistId);
    // 更新
    const changed = { ...board, nodes: { ...board.nodes, n1: { ...board.nodes.n1, text: '開始する' } } };
    await m.update(changed);
    assert.equal(JSON.parse(gh.gists.get(entry.gistId).files['board.json']).nodes[0].text, '開始する');
    // 別の端末からも共有の記録が見える
    const other = new ShareManager({ repo: 'owner/data', token: 'good-token', api: gh.api });
    await other.load();
    assert.equal(other.get('b1').gistId, entry.gistId);
    // やめる
    await other.remove('b1');
    assert.equal(gh.gists.has(entry.gistId), false);
    assert.equal(gh.read('shares.json').b1, undefined);
    assert.match(viewUrl('abc', 'https://example.github.io/flow-chart/'), /\/flow-chart\/view\.html\?g=abc$/);
  } finally {
    await gh.close();
  }
});

test('トークンに Gist の権限がなければ、その理由を返す', async () => {
  const gh = await startFakeGitHub({ gistsForbidden: true });
  try {
    const m = new ShareManager({ repo: 'owner/data', token: 'good-token', api: gh.api });
    await assert.rejects(m.create(board), (err) => err.reason === 'permission');
  } finally {
    await gh.close();
  }
});
