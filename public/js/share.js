// ボードの共有（閲覧のみ）。
//
// 共有するボードの内容（ノード・線・文字だけ）を GitHub の「シークレット Gist」に書き出し、
// 閲覧用ページ view.html?g=<Gist の ID> から誰でも見られるようにする。
//  - シークレット Gist は一覧や検索に出ず、リンクを知っている人だけが見られる
//  - 閲覧用ページはトークンを一切使わない（Gist は誰でも読める）。トークンが外に出ることはない
//  - どのボードをどの Gist で共有しているかは、データ用リポジトリ（非公開）の shares.json に記録する
import { live } from '../shared/ops.js';
import { GITHUB_API, githubRequest } from './github-sync.js';

export const SHARE_FILE = 'board.json';

/** 共有用の中身: 見るのに必要なものだけ（削除の記録・同期用の情報・手書きは含めない） */
export function boardSnapshot(board) {
  const strip = ({ u, c, deleted, ...rest }) => rest;
  return {
    format: 'flowchart-share',
    version: 1,
    name: board.name || '',
    updatedAt: Date.now(),
    nodes: live(board.nodes || {}).map(strip),
    edges: live(board.edges || {}).map(strip),
  };
}

/** 共有用の中身を、アプリで表示できるボードの形に戻す */
export function snapshotToBoard(snap, id = 'shared') {
  const nodes = {};
  const edges = {};
  for (const n of snap?.nodes || []) if (n && typeof n.id === 'string') nodes[n.id] = { ...n, u: 1, c: '' };
  for (const e of snap?.edges || []) if (e && typeof e.id === 'string') edges[e.id] = { ...e, u: 1, c: '' };
  return { id, name: String(snap?.name || ''), createdAt: 0, updatedAt: snap?.updatedAt || 0, nodes, edges };
}

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export class ShareError extends Error {
  constructor(reason, message) {
    super(message || reason);
    this.reason = reason; // 'permission' | 'notfound' | 'network' | 'other'
  }
}

/** 共有の管理（GitHub に保存する設定のときだけ使える） */
export class ShareManager {
  constructor({ repo, token, api = GITHUB_API }) {
    this.repo = repo;
    this.token = token;
    this.api = api;
    this.shares = {}; // boardId -> { gistId, owner, createdAt, updatedAt }
    this.sha = null;
    this.loaded = false;
  }

  req(opts) {
    return githubRequest({ api: this.api, token: this.token, ...opts });
  }

  async wrap(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ShareError) throw err;
      if (err.status === 401 || err.status === 403) throw new ShareError('permission', err.message);
      if (err.status) throw new ShareError('other', err.message);
      throw new ShareError('network', err.message);
    }
  }

  /** shares.json を読む */
  async load() {
    return this.wrap(async () => {
      const r = await this.req({ path: `/repos/${this.repo}/contents/shares.json` });
      if (r.status === 404) {
        this.shares = {};
        this.sha = null;
      } else {
        const meta = await r.res.json();
        this.sha = meta.sha;
        try {
          this.shares = JSON.parse(b64decode(meta.content || '')) || {};
        } catch {
          this.shares = {};
        }
      }
      this.loaded = true;
      return this.shares;
    });
  }

  get(boardId) {
    return this.shares[boardId] || null;
  }

  /** shares.json を書き換える（他の端末と同時に書いてぶつかったら、読み直してやり直す） */
  async saveWith(change, tries = 0) {
    change(this.shares);
    const body = { message: '共有の記録を更新', content: b64encode(JSON.stringify(this.shares, null, 2)) };
    if (this.sha) body.sha = this.sha;
    try {
      const r = await this.req({ method: 'PUT', path: `/repos/${this.repo}/contents/shares.json`, body });
      this.sha = (await r.res.json()).content.sha;
    } catch (err) {
      if ((err.status === 409 || err.status === 422) && tries < 3) {
        await this.load();
        return this.saveWith(change, tries + 1);
      }
      throw err;
    }
  }

  /** 閲覧用リンクを作る（ボードの内容をシークレット Gist に書き出す） */
  async create(board) {
    return this.wrap(async () => {
      if (!this.loaded) await this.load();
      const existing = this.get(board.id);
      if (existing) return existing;
      const r = await this.req({
        method: 'POST',
        path: '/gists',
        body: {
          description: `フローチャートの共有: ${board.name || ''}`,
          public: false,
          files: { [SHARE_FILE]: { content: JSON.stringify(boardSnapshot(board)) } },
        },
      });
      if (r.status === 404) throw new ShareError('permission', 'gists not allowed');
      const gist = await r.res.json();
      const entry = { gistId: gist.id, owner: gist.owner?.login || '', createdAt: Date.now(), updatedAt: Date.now() };
      await this.saveWith((s) => (s[board.id] = entry));
      return entry;
    });
  }

  /** 共有している内容を、いまのボードに合わせて更新する */
  async update(board) {
    return this.wrap(async () => {
      const entry = this.get(board.id);
      if (!entry) return null;
      const r = await this.req({
        method: 'PATCH',
        path: `/gists/${entry.gistId}`,
        body: { files: { [SHARE_FILE]: { content: JSON.stringify(boardSnapshot(board)) } } },
      });
      if (r.status === 404) {
        // Gist が GitHub 上で消された → 共有の記録も消す
        await this.saveWith((s) => delete s[board.id]);
        return null;
      }
      entry.updatedAt = Date.now();
      return entry;
    });
  }

  /** 共有をやめる（Gist を消すので、リンクは使えなくなる） */
  async remove(boardId) {
    return this.wrap(async () => {
      if (!this.loaded) await this.load();
      const entry = this.get(boardId);
      if (!entry) return;
      await this.req({ method: 'DELETE', path: `/gists/${entry.gistId}` });
      await this.saveWith((s) => delete s[boardId]);
    });
  }
}

/** 閲覧用ページの URL */
export function viewUrl(gistId, base = location.href) {
  return new URL(`view.html?g=${encodeURIComponent(gistId)}`, base).href;
}
