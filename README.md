# dsh-github-publish

给 DSH 用的小工具：**把本地插件/技能发到 GitHub**，以及**从 GitHub 链接装插件/技能**。
不需要 `git`、不需要 `gh`，只用 Node 直接调 GitHub API。

## 安装（两种方式）

**方式一（推荐）**：直接对 DSH 里的 agent 说

> 帮我安装 https://github.com/oooO0O0O0O0ooo/dsh-github-publish

**方式二（手动）**：
1. 本仓库 **Code → Download ZIP**，解压
2. 把整个文件夹放到 `C:\Users\<你>\.agents\skills\dsh-github-publish\`（文件夹里应直接有 `SKILL.md`）
3. 新开一个 DSH 会话

## 首次授权

```bash
node scripts/ghp.mjs setup
```

浏览器输入 8 位码即可，令牌只存本机。

## 常用命令

```bash
node scripts/ghp.mjs whoami
node scripts/ghp.mjs detect  <url|目录>
node scripts/ghp.mjs install <url|目录>
node scripts/ghp.mjs publish <目录> --version 1.2.0 --notes-file notes.md
node scripts/ghp.mjs status  --repo <owner/name>
```

发布支持 `--dry-run`（只预演不动仓库）、`--private`（建私有仓库）、`--name`（指定仓库名）。

## 它不做什么

- 不检查内容里有没有密钥/隐私文件——发布前请自己确认。
- 不直接安装 DSH 插件（需要 DSH 的插件管理器），但会把包装好并给出下一步。

## 许可

MIT
