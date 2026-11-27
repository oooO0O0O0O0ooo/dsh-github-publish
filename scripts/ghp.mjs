#!/usr/bin/env node
/**
 * ghp - GitHub publish/install helper for DSH plugins and skills.
 *
 * Commands:
 *   setup                授权并保存令牌（设备码流程），或 --token <t> 直接保存
 *   whoami               打印当前账号
 *   detect <url|path>    判断目标是「插件」「技能」还是「普通仓库」
 *   install <url|path>   安装技能到技能目录；插件则下载到缓存目录并给出安装指引
 *   publish <path>       把本地目录发布到 GitHub（提交 → 打标签 → 发 Release）
 *   status  [--repo o/r] 查看仓库最新提交、标签、发行版
 *
 * 全程不依赖 git / gh 命令行；只用 Node >= 18 的 fetch。
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, resolve, basename, sep, dirname } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import {
  api,
  deviceLogin,
  whoami,
  ensureRepo,
  getHead,
  createCommit,
  createTag,
  createRelease,
  downloadRepoFiles,
  readToken,
  saveToken,
  tokenHint,
} from './lib/github.mjs';

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.dsh-uploads', '.cache']);
const IGNORE_FILES = new Set(['.DS_Store', 'Thumbs.db']);
const MAX_FILE_BYTES = 20 * 1024 * 1024;

function log(...args) {
  console.log(...args);
}

function fail(message) {
  console.error(`错误: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i += 1;
      }
    } else {
      out._.push(token);
    }
  }
  return out;
}

function requireToken() {
  const token = readToken();
  if (token === '') fail(tokenHint());
  return token;
}

function slugify(name) {
  return (
    String(name)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 90) || 'repo'
  );
}

function walkFiles(root) {
  const files = [];
  const skipped = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue;
        visit(join(dir, entry.name));
      } else if (entry.isFile()) {
        if (IGNORE_FILES.has(entry.name)) continue;
        const full = join(dir, entry.name);
        const size = statSync(full).size;
        if (size > MAX_FILE_BYTES) {
          skipped.push(`${relative(root, full)} (${Math.round(size / 1024 / 1024)}MB)`);
          continue;
        }
        files.push({ path: relative(root, full).split(sep).join('/'), full });
      }
    }
  };
  visit(root);
  return { files, skipped };
}

function detectKindFromFileList(paths) {
  const hasRootSkill = paths.includes('SKILL.md');
  const hasNestedSkill = paths.some((p) => p.endsWith('/SKILL.md') && p.split('/').length === 2);
  if (hasRootSkill || hasNestedSkill) return 'skill';
  if (paths.includes('package.json')) return 'package';
  return 'repo';
}

function readSkillMeta(dir) {
  for (const candidate of ['SKILL.md', ...readdirSync(dir).filter((n) => n.endsWith('.md'))]) {
    try {
      const text = readFileSync(join(dir, candidate), 'utf8');
      if (!text.startsWith('---')) continue;
      const end = text.indexOf('\n---', 3);
      const front = text.slice(3, end === -1 ? undefined : end);
      const name = /(^|\n)name:\s*(.+)/.exec(front)?.[2]?.trim();
      const description = /(^|\n)description:\s*(.+)/.exec(front)?.[2]?.trim();
      return { name, description, file: candidate };
    } catch {}
  }
  return {};
}

function parseRepoRef(input) {
  const text = String(input).trim().replace(/\.git$/, '');
  const httpsMatch = /github\.com[/:]([^/]+)\/([^/]+)/i.exec(text);
  if (httpsMatch) return { owner: httpsMatch[1], name: httpsMatch[2] };
  const shortMatch = /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  if (shortMatch) return { owner: shortMatch[1], name: shortMatch[2] };
  return null;
}

function defaultSkillsRoot() {
  return join(process.env.USERPROFILE || homedir(), '.agents', 'skills');
}

function cacheRoot() {
  // Kept inside the OS temp directory on purpose: sandboxed shells can write
  // there, while %LOCALAPPDATA% is usually read-only for the agent.
  return join(tmpdir(), 'dsh-github-publish', 'downloads');
}

function bumpPackageVersion(dir, version) {
  const file = join(dir, 'package.json');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const next = text.replace(/("version"\s*:\s*)"[^"]+"/, `$1"${version}"`);
  if (next !== text) writeFileSync(file, next, 'utf8');
  return next !== text;
}

async function cmdSetup(args) {
  if (typeof args.token === 'string') {
    const token = args.token.trim();
    const path = saveToken(token);
    const me = await whoami(token);
    log(`已保存令牌到 ${path}`);
    log(`账号: ${me.login} (${me.html_url})`);
    return;
  }
  log('正在申请设备码，请在浏览器中完成授权…');
  const token = await deviceLogin({
    onCode: (info) => {
      log('');
      log(`  打开: ${info.verification_uri}`);
      log(`  输入: ${info.user_code}`);
      log('');
      log('等待授权中…');
    },
  });
  const path = saveToken(token);
  const me = await whoami(token);
  log(`授权成功，令牌已保存到 ${path}`);
  log(`账号: ${me.login} (${me.html_url})`);
}

async function cmdWhoami() {
  const token = requireToken();
  const me = await whoami(token);
  log(`login: ${me.login}`);
  log(`name:  ${me.name ?? ''}`);
  log(`url:   ${me.html_url}`);
}

async function cmdDetect(args) {
  const target = args._[1];
  if (!target) fail('用法: ghp detect <url|path>');
  const local = resolve(target);
  if (statSync(local, { throwIfNoEntry: false })?.isDirectory()) {
    const { files } = walkFiles(local);
    const kind = detectKindFromFileList(files.map((f) => f.path));
    const meta = kind === 'skill' ? readSkillMeta(local) : {};
    const pkg = kind === 'package' ? JSON.parse(readFileSync(join(local, 'package.json'), 'utf8')) : null;
    log(
      JSON.stringify(
        { kind: pkg?.dsh ? 'plugin' : kind, path: local, name: meta.name ?? pkg?.name ?? basename(local), files: files.length },
        null,
        2,
      ),
    );
    return;
  }
  const ref = parseRepoRef(target);
  if (!ref) fail('无法识别的目标，请给 GitHub 链接或本地目录');
  const token = readToken();
  const { files } = await downloadRepoFiles({ repoSlug: `${ref.owner}/${ref.name}`, token });
  const paths = files.map((f) => f.path);
  const kind = detectKindFromFileList(paths);
  let plugin = false;
  if (kind === 'package') {
    const pkgFile = files.find((f) => f.path === 'package.json');
    const pkg = JSON.parse(Buffer.from(pkgFile.base64, 'base64').toString('utf8'));
    plugin = Boolean(pkg.dsh?.bundle);
  }
  log(JSON.stringify({ kind: plugin ? 'plugin' : kind, repo: `${ref.owner}/${ref.name}`, files: paths.length }, null, 2));
}

async function cmdInstall(args) {
  const target = args._[1];
  if (!target) fail('用法: ghp install <url|path> [--as <name>] [--dir <skillsDir>]');
  const token = readToken();
  const local = resolve(target);
  let sourceDir = local;

  if (!statSync(local, { throwIfNoEntry: false })?.isDirectory()) {
    const ref = parseRepoRef(target);
    if (!ref) fail('无法识别的目标，请给 GitHub 链接或本地目录');
    const repoSlug = `${ref.owner}/${ref.name}`;
    const dest = join(cacheRoot(), ref.name);
    log(`下载 ${repoSlug} → ${dest}`);
    const { files } = await downloadRepoFiles({ repoSlug, token });
    for (const file of files) {
      const out = join(dest, file.path);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, Buffer.from(file.base64, file.encoding === 'base64' ? 'base64' : 'utf8'));
    }
    sourceDir = dest;
  }

  const { files } = walkFiles(sourceDir);
  const paths = files.map((f) => f.path);
  const kind = detectKindFromFileList(paths);

  if (kind === 'skill') {
    const meta = readSkillMeta(sourceDir);
    const name = args.as || meta.name || basename(sourceDir);
    const dest = join(args.dir || defaultSkillsRoot(), name);
    for (const file of files) {
      const out = join(dest, file.path);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, readFileSync(file.full));
    }
    log(JSON.stringify({ installed: 'skill', name, path: dest, files: files.length, next: '新开一个 DSH 会话即可加载该技能' }, null, 2));
    return;
  }

  if (kind === 'package') {
    const pkg = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8'));
    const dest = join(cacheRoot(), String(pkg.name ?? basename(sourceDir)).replace(/^@/, '').replace('/', '-'));
    for (const file of files) {
      const out = join(dest, file.path);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, readFileSync(file.full));
    }
    log(
      JSON.stringify(
        {
          installed: 'plugin-package',
          path: dest,
          isDshBundle: Boolean(pkg.dsh?.bundle),
          next: '让 agent 用 plugin_manager 的 install_bundle，target 传上面的 path；或 DSH → 插件 → 添加插件 选择该目录',
        },
        null,
        2,
      ),
    );
    return;
  }

  log(JSON.stringify({ installed: 'repo', path: sourceDir, note: '未识别为插件或技能，仅下载到本地' }, null, 2));
}

async function cmdPublish(args) {
  const dir = resolve(args._[1] ?? '.');
  const version = typeof args.version === 'string' ? args.version.replace(/^v/, '') : '';
  if (!version) fail('用法: ghp publish <path> --version <x.y.z> [--name <repo>] [--owner <o>] [--private] [--notes <text>] [--dry-run]');
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) fail(`目录不存在: ${dir}`);
  if (existsSync(join(dir, '.git'))) {
    log('提示: 目录里有 .git。API 发布会生成新提交，本地 git 历史不会同步；');
    log('      如果这个仓库平时用 git 管理，建议改用 git 提交并 push，避免两边分叉。');
  }

  const token = requireToken();
  const me = await whoami(token);
  const owner = args.owner || me.login;
  const name = slugify(args.name || basename(dir));
  const repoSlug = `${owner}/${name}`;
  const branch = 'main';
  const tag = `v${version}`;

  const bumped = bumpPackageVersion(dir, version);
  const { files, skipped } = walkFiles(dir);
  if (files.length === 0) fail('目录里没有可发布的文件');

  const kind = detectKindFromFileList(files.map((f) => f.path));
  if (args['dry-run']) {
    log(
      JSON.stringify(
        {
          dryRun: true,
          repo: repoSlug,
          tag,
          kind,
          files: files.length,
          bumpedPackageJson: bumped,
          skipped,
          private: Boolean(args.private),
        },
        null,
        2,
      ),
    );
    return;
  }

  log(`[1/5] 准备仓库 ${repoSlug}`);
  const { repo, created } = await ensureRepo({
    owner,
    name,
    token,
    privateRepo: Boolean(args.private),
    description: typeof args.description === 'string' ? args.description : '',
  });
  log(created ? '  已新建仓库' : '  仓库已存在，将追加提交');

  const activeBranch = repo.default_branch || branch;
  log(`[2/5] 读取 ${activeBranch} 当前提交`);
  let head = await getHead(repoSlug, activeBranch, token);
  if (head === '') {
    // An empty repository has no Git data yet: the Git data API answers 409
    // ("Git Repository is empty") until one commit exists. Seed it first.
    log('  仓库还是空的，先建一个初始提交');
    const seeded = await api(`/repos/${repoSlug}/contents/README.md`, {
      method: 'PUT',
      token,
      body: {
        message: 'init repository',
        content: Buffer.from(`# ${name}\n`, 'utf8').toString('base64'),
        branch: activeBranch,
      },
    });
    head = seeded.commit.sha;
  }

  log(`[3/5] 上传 ${files.length} 个文件`);
  const payload = files.map((file) => ({ path: file.path, base64: readFileSync(file.full).toString('base64') }));
  const message = typeof args.message === 'string' ? args.message : `release ${tag}`;
  const commit = await createCommit({
    repoSlug,
    branch: activeBranch,
    token,
    files: payload,
    message,
    parents: head ? [head] : [],
  });
  log(`  提交 ${commit.sha.slice(0, 7)}`);

  let tagResult = { created: false };
  if (!args['no-tag']) {
    log(`[4/5] 打标签 ${tag}`);
    tagResult = await createTag({ repoSlug, token, tag, sha: commit.sha });
    log(tagResult.created ? '  标签已创建' : `  标签未创建 (${tagResult.reason ?? 'unknown'})`);
  }

  let release = null;
  if (!args['no-release']) {
    log(`[5/5] 创建 Release ${tag}`);
    let body = '';
    if (typeof args.notes === 'string') body = args.notes;
    else if (typeof args['notes-file'] === 'string') body = readFileSync(args['notes-file'], 'utf8');
    release = await createRelease({ repoSlug, token, tag, name: tag, body });
  }

  log('');
  log(`仓库:   ${repo.html_url}`);
  log(`提交:   ${repo.html_url}/commit/${commit.sha}`);
  if (tagResult.created) log(`标签:   ${repo.html_url}/releases/tag/${tag}`);
  if (release) log(`发行版: ${release.html_url}`);
  if (skipped.length > 0) log(`跳过超大文件: ${skipped.join(', ')}`);
}

async function cmdStatus(args) {
  const token = requireToken();
  const raw = typeof args.repo === 'string' ? args.repo : args._[1];
  if (!raw) fail('用法: ghp status --repo <owner/name>');
  const ref = parseRepoRef(raw);
  if (!ref) fail('仓库格式应为 owner/name');
  const repoSlug = `${ref.owner}/${ref.name}`;
  const repo = await api(`/repos/${repoSlug}`, { token });
  const commits = await api(`/repos/${repoSlug}/commits?per_page=3`, { token });
  const tags = await api(`/repos/${repoSlug}/tags?per_page=5`, { token }).catch(() => []);
  const releases = await api(`/repos/${repoSlug}/releases?per_page=3`, { token }).catch(() => []);
  log(`仓库: ${repo.html_url} (${repo.private ? '私有' : '公开'})`);
  log(`默认分支: ${repo.default_branch}`);
  for (const c of commits) log(`  提交 ${c.sha.slice(0, 7)}  ${(c.commit.message || '').split('\n')[0]}`);
  for (const t of tags) log(`  标签 ${t.name}`);
  for (const r of releases) log(`  发行版 ${r.tag_name}  ${r.html_url}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  try {
    switch (command) {
      case 'setup':
        return await cmdSetup(args);
      case 'whoami':
        return await cmdWhoami();
      case 'detect':
        return await cmdDetect(args);
      case 'install':
        return await cmdInstall(args);
      case 'publish':
        return await cmdPublish(args);
      case 'status':
        return await cmdStatus(args);
      default:
        log('用法: ghp <setup|whoami|detect|install|publish|status> ...');
        log('  setup                       授权并保存 GitHub 令牌');
        log('  whoami                      显示当前账号');
        log('  detect  <url|path>          判断是插件、技能还是普通仓库');
        log('  install <url|path>          安装技能 / 下载插件包');
        log('  publish <path> --version X  发布到 GitHub（提交+标签+Release）');
        log('  status  --repo owner/name   查看仓库状态');
        process.exit(command ? 1 : 0);
    }
  } catch (err) {
    console.error(`失败: ${err.message}`);
    if (err.status === 401) console.error('令牌无效或已过期，请重新运行 setup。');
    if (err.status === 403) console.error('权限不足：令牌需要 repo 权限。');
    process.exit(1);
  }
}

main();
