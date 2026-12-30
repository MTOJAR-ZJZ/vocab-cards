# 六级词汇 · 网页版（Cloudflare 一键部署 + D1 增量云同步）

专攻「六级大纲有、四级大纲没有」的 **2065 个增量单词**（高频 650 / 中频 750 进主库，低频 665 进待补充池）。

- **一键部署成网站**：不用装 Node.js、不用敲命令行，点一下按钮即可上线。
- **多设备自动同步**：无需填服务器地址和令牌；扫二维码或点一下同步链接，手机电脑进度自动对齐。
- **分享给朋友不串数据**：每个人打开纯网址自动拥有独立学习空间；只有拿你的「同步链接 / 二维码」的人才能加入你的进度。
- **增量同步 + 强一致 D1**：只传改动的单词卡，日常一次同步几百字节～几 KB（原方案每次约 0.5MB）；Cloudflare D1 (SQLite) 强一致存储，按词条时间戳原子「新者胜」，迟到旧数据不会覆盖新进度。

## 一键部署到 Cloudflare（免费）

先把这个仓库放到你自己的 GitHub 账号下（仓库公开即可，代码里不含任何密码，进度数据全部存在 D1 数据库里），然后点击下面按钮：

> 部署时 Cloudflare 会自动：在你的 GitHub 下克隆一份仓库 → 自动创建并绑定 D1 数据库（自动回填 database_id）→ 自动构建 `public/index.html` 并发布 → 配置好以后 push 代码自动更新线上。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MTOJAR-ZJZ/vocab-cards)

**按钮操作步骤**（全程约 2 分钟）：
1. 点上面按钮 → 登录 GitHub / Cloudflare（没有 Cloudflare 账号可用 GitHub 一键注册，免费版无需绑信用卡）。
2. 页面显示要创建的资源（`vocab-cards` Worker、`vocab-cards-db` D1 数据库），直接点 **Create and deploy（创建并部署）**。**不需要改任何环境变量。**
3. 等待约 1～2 分钟部署完成，点击输出的地址 `https://vocab-cards.<你的子域>.workers.dev` 打开网站即可使用。

> 注意：一键部署会在**你自己的 GitHub 账号下生成一个新仓库**并关联自动部署。以后修改词库想自动更新网站，请推送你账号下这个被生成的仓库（Cloudflare 后台 Workers Builds 里也能看到对应的仓库地址）。

### 国内访问优化（可选）
- `*.workers.dev` 在部分地区/运营商可能直连不稳定，可先手机流量和家里宽带各测一下。
- 若不稳定，买一个便宜域名（如 `.xyz` / `.top` 首年几块钱到十几块钱，把 DNS 托管到 Cloudflare），在 Cloudflare 控制台 **Workers & Pages → vocab-cards → Settings → Domains & Routes → Add Custom Domain** 绑定即可。**走 Cloudflare 海外节点无需 ICP 备案**，绑定后访问国内更快更稳。

---

## 日常使用与分发

### 1. 自己的多设备同步（电脑 ↔ 手机）
- 第一台设备打开网站后，**自动创建你的专属学习空间**并开启自动同步（所有进度存在云端 D1，同时本地浏览器保留一份秒开缓存）。
- 点右上角「云同步」（手机点右上角 `⋯` → `云同步`）：
  - **同步链接 / 二维码**：在新手机或另一台电脑扫码，或把链接发到微信「文件传输助手」点开，自动加入同一空间合并进度，不用填任何地址或密码。
  - 同步机制：每次评级/改等级后 **4 秒内自动增量上传**；切回页面时自动拉取最新改动；每 60 秒轻量兜底拉取；退出/切后台时尽力把几 KB 的增量包 `sendBeacon` 上传。

### 2. 分发网站给朋友 / 同事
- 在「云同步」弹窗里复制 **「网站网址」**（不带 `#s=` 的纯网址）发给别人。
- 对方第一次打开时会**自动生成独立的空间码**，从 1400 主库 / 665 待补充初始状态开始，**不会**和你的学习记录混在一起。

### 3. 本地离线 HTML 怎么用
- 项目根目录的 `index.html` 依然是**纯单文件、可双击离线使用**的版本（数据存本机浏览器 `localStorage`）。
- 想让本地双击的 HTML 和线上网站共用进度：在本地 HTML 里打开「云同步 → 高级选项」，把「服务器地址」填为你的 Workers 网址（如 `https://vocab-cards.xxx.workers.dev`）保存，再点「加入其他空间」填入同步链接或空间码即可。（本地与线上 localStorage 独立，但都会合并到同一个云端空间。）

---

## 本地开发与预览

### 无需安装依赖，直接本地预览（含模拟云端同步）
电脑装了 Node.js 18+ 即可，**不用 `npm install`**：

```bash
node scripts/build.mjs          # 构建 public/index.html 和根目录 index.html
node test/dev-server.mjs        # 启动 http://127.0.0.1:8792/ （真实运行 worker.js，内存模拟 D1）
```
在本机开两个浏览器窗口测试：一个打开 `http://127.0.0.1:8792/`，另一个复制第一个窗口弹窗里的同步链接打开，即可体验实时增量同步。（注意：`dev-server.mjs` 的云端数据存内存，进程关闭后云端模拟数据清空，仅用于测试。）

### 使用真实 Cloudflare D1 本地调试（可选）
```bash
npm install
npm run dev    # 自动 build + wrangler dev（本地 SQLite 模拟 D1）
```

### 修改词库 / 词条文案
1. 编辑 `src/notes/01-high.txt` 等（格式：`单词|||词性释义|||例句英|||例句中(|||例句英|||例句中)`，共 4/6/8 段）。
2. 回写并构建：
   ```bash
   cd src && python apply_notes.py   # 应输出 miss 0 / unused 0
   cd .. && python src/build.py      # 或 npm run build（纯 Node 无需 Python），都会同时更新 public/index.html 与 index.html
   ```
3. **如果新增/删除了词条（改变了 seed 数量或列表）**，必须把 `src/template.html` 里的 `seedTag: 'cet6-gap-v1'` 升级为 `'cet6-gap-v2'`（以此类推），老用户缓存才会自动合并新词。改完重新 build，并提交推送到一键部署生成的那个 GitHub 仓库，Cloudflare 会自动重新发布。

## 目录结构

```
vocab-cards/
├── wrangler.jsonc          # Cloudflare 配置（一键部署按钮自动创建 D1 并回填 database_id）
├── package.json            # 构建/部署脚本与 wrangler 依赖
├── worker.js               # Worker：/api/sync（D1 增量同步 + LWW 原子合并）+ 静态资源托管
├── scripts/build.mjs       # 纯 Node 构建脚本（CI 自动构建用，无需 Python）
├── public/index.html       # 线上网页构建产物（含词库、样式、逻辑、内嵌二维码库）
├── index.html              # 同一份单文件，供本地双击离线使用
├── src/
│   ├── template.html       # 前端唯一源码（含内嵌 qrcode-generator MIT 库）
│   ├── build.py            # Python 构建脚本（同步输出 index.html 与 public/index.html）
│   ├── apply_notes.py      # notes/*.txt 回写 seed/*.json
│   ├── seed/  notes/       # 词库数据
└── test/                   # Worker 单元测试与 Playwright 双设备测试脚本（部署按钮不会用到）
```

## 安全与隐私说明
- 每个学习空间用 **20 位随机空间码**（约 119 位熵）标识，空间码本身就是访问凭证（不可枚举），因此**不需要配置任何共享 TOKEN 环境变量**。
- 同步链接里的 `#s=空间码` 位于 URL 哈希（#）之后，浏览器**不会**把 `#` 后的内容发送给服务器路径或 Referer 日志；页面打开读取后会自动用 `history.replaceState` 把地址栏里的空间码清掉，避免你后续复制普通网址时误把自己的空间码发出去。
- 请像保管密码一样保管你的「同步链接」：拿到它的人就能查看并合并该空间的学习进度。
- D1 表首次请求自动创建（`CREATE TABLE IF NOT EXISTS`），无需手动执行迁移。免费额度每天 500 万行读取 / 10 万行写入，个人多设备使用绰绰有余。
