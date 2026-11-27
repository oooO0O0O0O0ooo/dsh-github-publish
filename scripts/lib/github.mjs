/**
 * Minimal GitHub REST client for the dsh-github-publish skill.
 *
 * Design notes:
 * - No dependencies: global fetch (Node >= 18) only.
 * - No `git` binary required: publishing goes through the Git data API
 *   (blobs -> tree -> commit -> ref), so a fresh machine needs nothing installed.
 * - The token is read from GITHUB_TOKEN / GH_TOKEN or from the local config file.
 * - Proxy: honoured through the standard HTTPS_PROXY / NODE_USE_ENV_PROXY setup
 *   that the launcher (or the agent) provides.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';

export const API = 'https://api.github.com';
export const OAUTH_HOST = 'https://github.com';
export const CLIENT_ID = '178c6fc778ccc68e1d6a'; // GitHub CLI's public OAuth app

function configDir() {
  const base = process.env.LOCALAPPDATA || process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'dsh-github-publish');
}

export const TOKEN_PATH = join(configDir(), 'token');

export function readToken() {
  const fromEnv = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  if (fromEnv !== '') return fromEnv;
  try {
    return readFileSync(TOKEN_PATH, 'utf8').trim();
  } catch {
    return '';
  }
}

export function saveToken(token) {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(TOKEN_PATH, `${token.trim()}\n`, { encoding: 'utf8', mode: 0o600 });
  return TOKEN_PATH;
}

export function tokenHint() {
  return [
    '没有找到 GitHub 令牌。三选一：',
    '  1) node scripts/ghp.mjs setup            （浏览器输码授权，推荐）',
    '  2) node scripts/ghp.mjs setup --token <t>',
    '  3) 设置环境变量 GITHUB_TOKEN',
  ].join('\n');
}

/** One API call. Returns parsed JSON, throws on non-2xx with status attached. */
export async function api(path, { method = 'GET', body, token, headers = {} } = {}) {
  const url = path.startsWith('http') ? path : API + path;
  const res = await fetch(url, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'dsh-github-publish',
      'x-github-api-version': '2022-11-28',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = text === '' ? null : JSON.parse(text);
  } catch {
    data = text;
  }
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> ${res.status}${data && data.message ? ` (${data.message})` : ''}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/** Device-flow login. Returns a token string. */
export async function deviceLogin({ scope = 'repo read:org gist workflow', onCode } = {}) {
  const post = async (url, payload) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'dsh-github-publish' },
      body: JSON.stringify(payload),
    });
    return res.json();
  };
  const start = await post(`${OAUTH_HOST}/login/device/code`, { client_id: CLIENT_ID, scope });
  if (!start.device_code) throw new Error(`device code 获取失败: ${JSON.stringify(start)}`);
  if (onCode) onCode(start);
  const deadline = Date.now() + (start.expires_in ?? 900) * 1000;
  let interval = (start.interval ?? 5) * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval));
    let res;
    try {
      res = await post(`${OAUTH_HOST}/login/oauth/access_token`, {
        client_id: CLIENT_ID,
        device_code: start.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
    } catch {
      continue;
    }
    if (res.access_token) return res.access_token;
    if (res.error === 'slow_down') interval += 5000;
    else if (res.error !== 'authorization_pending') throw new Error(`授权失败: ${res.error ?? 'unknown'}`);
  }
  throw new Error('授权超时，请重新运行 setup');
}

export async function whoami(token) {
  return api('/user', { token });
}

/** Create the repository when it does not exist yet. Returns { repo, created }. */
export async function ensureRepo({ owner, name, token, privateRepo = false, description = '' }) {
  try {
    const repo = await api(`/repos/${owner}/${name}`, { token });
    return { repo, created: false };
  } catch (err) {
    if (err.status !== 404) throw err;
  }
  const repo = await api('/user/repos', {
    method: 'POST',
    token,
    body: { name, private: privateRepo, description, auto_init: true },
  });
  return { repo, created: true };
}

export async function getHead(repoSlug, branch, token) {
  try {
    const ref = await api(`/repos/${repoSlug}/git/ref/heads/${branch}`, { token });
    return ref.object.sha;
  } catch (err) {
    if (err.status === 404 || err.status === 409) return '';
    throw err;
  }
}

export async function createCommit({ repoSlug, branch, token, files, message, parents }) {
  const blobs = await mapLimit(files, 8, async (file) => {
    const blob = await api(`/repos/${repoSlug}/git/blobs`, {
      method: 'POST',
      token,
      body: { content: file.base64, encoding: 'base64' },
    });
    return { path: file.path, mode: '100644', type: 'blob', sha: blob.sha };
  });
  const tree = await api(`/repos/${repoSlug}/git/trees`, {
    method: 'POST',
    token,
    body: { tree: blobs },
  });
  const commit = await api(`/repos/${repoSlug}/git/commits`, {
    method: 'POST',
    token,
    body: { message, tree: tree.sha, parents },
  });
  if (parents.length === 0) {
    await api(`/repos/${repoSlug}/git/refs`, {
      method: 'POST',
      token,
      body: { ref: `refs/heads/${branch}`, sha: commit.sha },
    });
  } else {
    await api(`/repos/${repoSlug}/git/refs/heads/${branch}`, {
      method: 'PATCH',
      token,
      body: { sha: commit.sha, force: false },
    });
  }
  return commit;
}

export async function createTag({ repoSlug, token, tag, sha }) {
  try {
    await api(`/repos/${repoSlug}/git/refs`, {
      method: 'POST',
      token,
      body: { ref: `refs/tags/${tag}`, sha },
    });
    return { created: true };
  } catch (err) {
    if (err.status === 422) return { created: false, reason: 'tag already exists' };
    throw err;
  }
}

export async function createRelease({ repoSlug, token, tag, name, body }) {
  try {
    return await api(`/repos/${repoSlug}/releases`, {
      method: 'POST',
      token,
      body: { tag_name: tag, name, body, draft: false, prerelease: false },
    });
  } catch (err) {
    if (err.status === 422) return null; // release for this tag already exists
    throw err;
  }
}

export async function downloadRepoFiles({ repoSlug, token, ref = 'HEAD' }) {
  const meta = await api(`/repos/${repoSlug}`, { token });
  const branch = ref === 'HEAD' ? meta.default_branch : ref;
  const tree = await api(`/repos/${repoSlug}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { token });
  const blobs = tree.tree.filter((item) => item.type === 'blob');
  const files = await mapLimit(blobs, 6, async (item) => {
    const blob = await api(`/repos/${repoSlug}/git/blobs/${item.sha}`, { token });
    return { path: item.path, base64: blob.content, encoding: blob.encoding };
  });
  return { meta, files };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

export { mapLimit, tmpdir };
