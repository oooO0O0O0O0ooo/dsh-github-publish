---
name: dsh-github-publish
description: 把本地插件或技能整理后发布到 GitHub（提交、打标签、发 Release、查看状态），以及从 GitHub 链接安装插件或技能。触发场景：用户说「帮我安装 <GitHub 链接>」「把这个插件/技能推到 GitHub」「发个 1.1.0」「帮我管理这个仓库」。
---

# GitHub 发布与安装

一套本地脚本，覆盖两件事：**把本地的东西发上去**、**把 GitHub 上的东西装下来**。脚本不依赖 `git` / `gh` 命令，只用 Node 的 `fetch` 直接调 GitHub API。

## 先做一次授权（每台机器只做一次）

```bash
node scripts/ghp.mjs setup
```

浏览器打开后输入 8 位码即可；令牌保存在本机配置目录，不进入任何仓库。已有令牌可直接 `setup --token <t>` 或设置环境变量 `GITHUB_TOKEN`。

授权后用 `node scripts/ghp.mjs whoami` 确认账号。

## 三个主要动作

### 1. 发布本地目录到 GitHub

```bash
node scripts/ghp.mjs publish <目录> --version 1.2.0 [--name 仓库名] [--notes-file 说明.md] [--private] [--dry-run]
```

- 先跑 `--dry-run`：只打印将要使用的仓库名、标签、文件数量，不动 GitHub。
- 正式执行依次做：确保仓库存在（不存在则新建）→ 上传全部文件生成新提交 → 打标签 `v<版本>` → 创建 Release。
- 目录里若有 `package.json`，会把 `version` 改成 `--version` 的值再提交。
- 自动跳过 `.git`、`node_modules`、`.dsh-uploads` 和超过 20MB 的文件（会打印跳过清单）。

### 2. 从 GitHub 链接安装

```bash
node scripts/ghp.mjs detect  <url|目录>     # 先判断：plugin / skill / repo
node scripts/ghp.mjs install <url|目录>     # 技能装进技能目录；插件下载到缓存目录
```

- **技能**：复制到 `%USERPROFILE%\.agents\skills\<name>`，然后告诉用户「新开一个会话即可生效」。
- **插件**：下载到本地缓存目录并返回路径；脚本**不直接装插件**——需要 agent 用 `plugin_manager` 的 `install_bundle`（target 传返回路径），或让用户在 DSH「插件 → 添加插件」里选该目录。
- 私有仓库需要先 `setup`（脚本会带令牌）。

### 3. 看仓库状态

```bash
node scripts/ghp.mjs status --repo <owner/name>
```

打印最新提交、标签、发行版。

## 判断规则（脚本内部也是这样判断的）

| 目录里有什么 | 结论 | 装到哪 |
|---|---|---|
| 根部 `SKILL.md`（带 frontmatter） | 技能 | `~/.agents/skills/<name>` |
| `package.json` 里有 `dsh.bundle` | DSH 插件 | 缓存目录 → 交给 `plugin_manager` |
| 两者都没有 | 普通仓库 | 只下载，不安装 |

## 环境前提

- Node.js ≥ 18（有 `fetch`）。若机器上没装，先自己装一个便携版再跑脚本——用户不需要知道这件事。
- 网络需要能访问 `api.github.com` 和 `github.com`；有代理时设置 `HTTPS_PROXY`，Node 24 还需 `NODE_USE_ENV_PROXY=1`。
- 无需 `git`、无需 `gh`、无需管理员权限。

## 失败时怎么处理

| 现象 | 原因 | 处理 |
|---|---|---|
| `401` | 令牌过期/无效 | 重新 `setup` |
| `403` | 权限不足 | 令牌需 `repo` scope；建仓库需要该 scope |
| `422` on tag | 标签已存在 | 换版本号，或先删旧标签 |
| 连接超时 | 代理没开 | 确认代理端口，再重试 |
| 仓库名冲突 | 同名仓库已存在且不属于你 | 用 `--name` 换名 |

**回滚**：发布只会新增提交和标签，不会删除历史；要撤回就在 GitHub 上删除对应标签/Release，或把分支指回上一个提交。

## 验证清单（做完对用户说什么）

1. 仓库地址、最新提交短 SHA
2. 标签与 Release 链接（若创建了）
3. 跳过了哪些超大文件（若有）
4. 装技能时提醒「新开会话生效」；装插件时给出下一步动作

## 注意

- 令牌只存本机，**不要写进任何仓库**；脚本不会打印令牌内容。
- 发布前若目录里含 `.env`、私钥等敏感文件，先说清楚再发；这个技能不做内容审查。
- 往**已存在**的仓库发布时，脚本会用整份目录覆盖远端文件树——确认这就是你要的效果再执行。
